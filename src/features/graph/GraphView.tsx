import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { GitCommitHorizontal } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent, RefObject } from "react";
import { useTranslation } from "react-i18next";
import { DETAIL_REGION_ID } from "../../app/regions";
import type { RepoTab } from "../../app/store/tabs";
import { toast, Tooltip } from "../../design/primitives";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import { toIpcError } from "../../ipc/errors";
import { getRefs } from "../../ipc/repo";
import { buildBadgeMap } from "./badges";
import type { Badge } from "./badges";
import { formatAbsoluteDate, formatDate } from "./formatDate";
import { GraphCanvas } from "./GraphCanvas";
import { noopScrollToIndex, useGraphNav } from "./nav";
import { RefBadges } from "./RefBadges";
import { useSelectedCommit, useSelection } from "./selection";
import { useGraphRows } from "./useGraphRows";
import type { GraphRows } from "./useGraphRows";
import styles from "./GraphView.module.css";

export const ROW_HEIGHT = 28;
export const LANE_WIDTH = 14;
const MAX_VISIBLE_LANES = 12;
const OVERSCAN = 12;
const SKELETON_ROWS = 24;

export function graphColumnWidth(maxLanes: number): number {
  return Math.min(Math.max(maxLanes, 1), MAX_VISIBLE_LANES) * LANE_WIDTH + 12;
}

const rowElementId = (tabId: string, index: number) =>
  `graph-row-${tabId.replace(/[^A-Za-z0-9_-]/g, "_")}-${index}`;

/** Deterministic, varied skeleton widths so placeholder rows don't look like a barcode. */
function skeletonWidth(index: number): string {
  return `${38 + ((index * 37) % 41)}%`;
}

interface CommitRowProps {
  index: number;
  start: number;
  id: string;
  row: GraphPageRow | undefined;
  badges: readonly Badge[] | undefined;
  selected: boolean;
  graphWidth: number;
  language: string;
  onSelect(index: number): void;
}

const CommitRow = memo(function CommitRow({
  index,
  start,
  id,
  row,
  badges,
  selected,
  graphWidth,
  language,
  onSelect,
}: CommitRowProps) {
  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    // Respond on press, not release.
    if (e.button === 0) onSelect(index);
  }

  return (
    <div
      role="row"
      id={id}
      aria-rowindex={index + 1}
      aria-selected={selected}
      aria-busy={row ? undefined : true}
      className={styles.row}
      style={{ transform: `translateY(${start}px)` }}
      onPointerDown={onPointerDown}
    >
      <div role="gridcell" className={styles.graphCell} style={{ width: graphWidth }} />
      {row ? (
        <>
          <div role="gridcell" className={styles.message}>
            {badges && <RefBadges badges={badges} />}
            <span className={styles.summary}>{row.commit.summary}</span>
          </div>
          <div role="gridcell" className={styles.author}>
            {row.commit.authorName}
          </div>
          <div role="gridcell" className={styles.date}>
            <Tooltip content={formatAbsoluteDate(row.commit.authorTime, language)} side="top">
              <span>{formatDate(row.commit.authorTime, language)}</span>
            </Tooltip>
          </div>
          <div role="gridcell" className={styles.sha}>
            {row.commit.shortId}
          </div>
        </>
      ) : (
        <div role="gridcell" className={styles.skeletonCell}>
          <span className={styles.skeleton} style={{ width: skeletonWidth(index) }} />
        </div>
      )}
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
  badges: Map<string, Badge[]>;
  headId: string | null;
  onScrolledChange?(scrolled: boolean): void;
}

function GraphGrid({ tab, rows, badges, headId, onScrolledChange }: GraphGridProps) {
  const { t, i18n } = useTranslation();
  const { total, maxLanes, getRow, findIndex, setVisibleRange } = rows;
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inset = useToolbarInset(scrollRef);
  const graphWidth = graphColumnWidth(maxLanes);
  const selectedId = useSelectedCommit(tab.id);
  const select = useSelection((s) => s.select);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const scrolledRef = useRef(false);

  const setRef = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;
    setScrollElement(el);
  }, []);

  // The app does not use React Compiler; the instance reaches callbacks through `latest`.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: total,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
    paddingStart: inset,
    scrollPaddingStart: inset,
    useFlushSync: false,
  });
  const items = virtualizer.getVirtualItems();
  const firstVisible = items[0]?.index ?? 0;
  const lastVisible = items[items.length - 1]?.index ?? 0;

  useEffect(() => {
    setVisibleRange(firstVisible, lastVisible);
  }, [firstVisible, lastVisible, setVisibleRange]);

  // Latest values for stable callbacks.
  const latest = useRef({ getRow, findIndex, activeIndex, selectedId, virtualizer });
  useLayoutEffect(() => {
    latest.current = { getRow, findIndex, activeIndex, selectedId, virtualizer };
  });

  const moveTo = useCallback(
    (index: number, align: "auto" | "center" = "auto") => {
      setActiveIndex(index);
      latest.current.virtualizer.scrollToIndex(index, { align });
      const row = latest.current.getRow(index);
      if (row) select(tab.id, row.commit.id);
    },
    [select, tab.id],
  );

  const onSelect = useCallback(
    (index: number) => {
      setActiveIndex(index);
      const row = latest.current.getRow(index);
      if (row) select(tab.id, row.commit.id);
    },
    [select, tab.id],
  );

  // A keyboard jump onto a row that wasn't loaded yet: select it once it arrives.
  useEffect(() => {
    if (activeIndex === null) return;
    const row = getRow(activeIndex);
    if (row && row.commit.id !== latest.current.selectedId) select(tab.id, row.commit.id);
    // Only when the active index or the loaded data changes, not on selection changes.
  }, [activeIndex, getRow, select, tab.id]);

  // Selection set elsewhere (a previous visit to this tab, the sidebar): find its row.
  useEffect(() => {
    if (selectedId === null) return;
    const { activeIndex: current, getRow: rowAt, findIndex: find } = latest.current;
    if (current !== null) {
      const row = rowAt(current);
      if (!row || row.commit.id === selectedId) return;
    }
    const index = find(selectedId);
    if (index === undefined) return;
    setActiveIndex(index);
    if (current === null) latest.current.virtualizer.scrollToIndex(index, { align: "center" });
  }, [selectedId, getRow]);

  // Other features (the sidebar) jump to rows through the nav store.
  useEffect(() => {
    const scrollToIndex = (index: number) =>
      latest.current.virtualizer.scrollToIndex(index, { align: "center" });
    useGraphNav.setState({ scrollToIndex });
    return () => {
      if (useGraphNav.getState().scrollToIndex === scrollToIndex) {
        useGraphNav.setState({ scrollToIndex: noopScrollToIndex });
      }
    };
  }, []);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const last = total - 1;
    const current = activeIndex;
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
    moveTo(next);
  }

  function onScroll() {
    const scrolled = (scrollRef.current?.scrollTop ?? 0) > 0;
    if (scrolled !== scrolledRef.current) {
      scrolledRef.current = scrolled;
      onScrolledChange?.(scrolled);
    }
  }

  useEffect(() => () => onScrolledChange?.(false), [onScrolledChange]);

  const activeRow = activeIndex === null ? undefined : getRow(activeIndex);
  const isSelected = (index: number, row: GraphPageRow | undefined) =>
    row ? row.commit.id === selectedId : index === activeIndex;

  return (
    <div
      ref={setRef}
      className={styles.scroller}
      role="grid"
      aria-label={t("graph.label")}
      aria-rowcount={total}
      aria-colcount={5}
      aria-activedescendant={
        activeIndex !== null && (activeRow === undefined || activeRow.commit.id === selectedId)
          ? rowElementId(tab.id, activeIndex)
          : undefined
      }
      tabIndex={0}
      onKeyDown={onKeyDown}
      onScroll={onScroll}
    >
      <div className={styles.content} style={{ height: virtualizer.getTotalSize() }}>
        <GraphCanvas
          scrollElement={scrollElement}
          total={total}
          rowHeight={ROW_HEIGHT}
          laneWidth={LANE_WIDTH}
          width={graphWidth}
          paddingStart={inset}
          getRow={getRow}
          headId={headId}
        />
        {items.map((item) => {
          const row = getRow(item.index);
          return (
            <CommitRow
              key={item.key}
              index={item.index}
              start={item.start}
              id={rowElementId(tab.id, item.index)}
              row={row}
              badges={row ? badges.get(row.commit.id) : undefined}
              selected={isSelected(item.index, row)}
              graphWidth={graphWidth}
              language={i18n.language}
              onSelect={onSelect}
            />
          );
        })}
      </div>
    </div>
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
  /** Rows sit under the floating toolbar: lets the shell show its scroll-edge hairline. */
  onScrolledChange?(scrolled: boolean): void;
}

/**
 * The commit graph of one Repository Tab: a virtualized grid of commit rows with
 * the lane graph drawn on a single canvas beside them. Render with `key={tab.id}`.
 */
export function GraphView({ tab, onScrolledChange }: GraphViewProps) {
  const { t } = useTranslation();
  const rows = useGraphRows(tab.repoId);
  const refs = useQuery({
    queryKey: ["refs", tab.repoId],
    queryFn: async () => {
      try {
        return await getRefs(tab.repoId ?? "");
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: tab.repoId !== null,
  });

  const head = tab.head;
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
  useEffect(() => {
    if (message !== null) toast(t("graph.loadFailed", { message }), { kind: "error" });
  }, [message, t]);

  let body;
  if (rows.status === "idle" || rows.status === "loading") {
    body = <LoadingRows />;
  } else if (rows.status === "error") {
    body = (
      <div className={styles.state} role="alert">
        <p className={styles.stateTitle}>
          {t("graph.loadFailed", { message: rows.error?.message ?? "" })}
        </p>
      </div>
    );
  } else if (rows.total === 0) {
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
