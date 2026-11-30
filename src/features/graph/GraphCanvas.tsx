import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import type { GraphRow } from "../../ipc/bindings/GraphRow";
import { drawGraph } from "./drawGraph";
import type { WipNode } from "./drawGraph";
import styles from "./GraphView.module.css";

/** Backing-store height cap in device pixels (WebKit/GPU texture limits, memory). */
export const MAX_BACKING_PX = 8192;

/**
 * Rows the canvas covers: the viewport plus half a viewport above and below, cut down
 * so the backing store stays within MAX_BACKING_PX. A viewport too tall even for that
 * is drawn at a reduced pixel ratio rather than left partly blank.
 */
export function canvasWindow(viewportRows: number, rowHeight: number, dpr: number) {
  const buffer = Math.ceil(viewportRows / 2) + 1;
  const capRows = Math.floor(MAX_BACKING_PX / (rowHeight * dpr));
  const windowRows = Math.max(viewportRows + 2, Math.min(viewportRows + 2 * buffer, capRows));
  const scale = Math.min(dpr, MAX_BACKING_PX / (windowRows * rowHeight));
  const margin = Math.floor((windowRows - viewportRows) / 4);
  return { windowRows, margin, scale };
}

const LANE_TOKENS = Array.from({ length: 8 }, (_, i) => `--lane-${i}`);

interface Palette {
  lanes: string[];
  accent: string;
}

function readPalette(): Palette {
  const css = getComputedStyle(document.documentElement);
  return {
    lanes: LANE_TOKENS.map((t) => css.getPropertyValue(t).trim()),
    accent: css.getPropertyValue("--accent").trim(),
  };
}

/** Lane colors + accent from the design tokens, re-read when the theme changes. */
function usePalette(): Palette {
  const [palette, setPalette] = useState(readPalette);
  useEffect(() => {
    const update = () => setPalette(readPalette());
    const scheme =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    scheme?.addEventListener("change", update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => {
      scheme?.removeEventListener("change", update);
      observer.disconnect();
    };
  }, []);
  return palette;
}

/** `devicePixelRatio`, updated when the window moves to a display with another density. */
function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const update = () => setDpr(window.devicePixelRatio || 1);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [dpr]);
  return dpr;
}

export interface GraphCanvasProps {
  scrollElement: HTMLElement | null;
  total: number;
  rowHeight: number;
  laneWidth: number;
  /** CSS width of the graph column. */
  width: number;
  /** Space above row 0 inside the scroll content (the floating toolbar's inset). */
  paddingStart: number;
  getRow(index: number): GraphPageRow | undefined;
  headId: string | null;
  /** Lanes the column can show; deeper lanes are clamped to the last one. */
  visibleLanes: number;
  /** More lanes exist than fit: fade the column's right edge. */
  overflowing: boolean;
  /** The WIP row at row 0 (rows are display rows: `getRow(0)` is then undefined). */
  wip?: WipNode | null;
}

/**
 * One canvas for the whole graph column. It lives inside the scrolled content and
 * covers the viewport plus about half a viewport above and below (see
 * `canvasWindow`), so native scrolling moves
 * lines and rows together with no lag; it is repositioned and redrawn (in
 * `requestAnimationFrame`) only when the viewport nears its edge, when rows load,
 * or when size, theme or pixel density change.
 */
export const GraphCanvas = memo(function GraphCanvas(props: GraphCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const latest = useRef(props);
  const palette = usePalette();
  const dpr = useDevicePixelRatio();
  const view = useRef({ first: -1, rows: 0, dirty: true, frame: 0, palette, dpr });

  useLayoutEffect(() => {
    latest.current = props;
    view.current.palette = palette;
    view.current.dpr = dpr;
  });

  const draw = useCallback(() => {
    const v = view.current;
    v.frame = 0;
    const {
      scrollElement,
      total,
      rowHeight,
      laneWidth,
      width,
      paddingStart,
      getRow,
      headId,
      visibleLanes,
      wip,
    } = latest.current;
    const canvas = canvasRef.current;
    if (!canvas || !scrollElement) return;
    const viewportRows = Math.ceil(scrollElement.clientHeight / rowHeight);
    if (viewportRows === 0) return;
    const { windowRows, margin, scale } = canvasWindow(viewportRows, rowHeight, v.dpr);
    const scrollRow = Math.max(0, Math.floor((scrollElement.scrollTop - paddingStart) / rowHeight));
    const end = v.first + windowRows;
    const outside =
      v.first < 0 ||
      v.rows !== windowRows ||
      scrollRow < v.first + (v.first > 0 ? margin : 0) ||
      scrollRow + viewportRows > end - (end < total ? margin : 0);
    if (!outside && !v.dirty) return;

    if (outside) {
      v.first = Math.max(0, scrollRow - Math.floor((windowRows - viewportRows) / 2));
    }
    v.rows = windowRows;
    v.dirty = false;

    const cssHeight = windowRows * rowHeight;
    const backingWidth = Math.round(width * scale);
    const backingHeight = Math.min(MAX_BACKING_PX, Math.round(cssHeight * scale));
    if (canvas.width !== backingWidth) canvas.width = backingWidth;
    if (canvas.height !== backingHeight) canvas.height = backingHeight;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${cssHeight}px`;
    canvas.style.transform = `translateY(${paddingStart + v.first * rowHeight}px)`;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    // One row above the window: its edges run into the window's first row.
    const from = Math.max(0, v.first - 1);
    const to = Math.min(total - 1, v.first + windowRows);
    const rows: (GraphRow | undefined)[] = [];
    const merges: boolean[] = [];
    let headRow: number | undefined;
    for (let i = from; i <= to; i++) {
      const row = getRow(i);
      rows.push(row?.graph);
      merges.push((row?.commit.parents.length ?? 0) >= 2);
      if (row && row.commit.id === headId) headRow = i;
    }
    drawGraph(ctx, rows, {
      rowHeight,
      laneWidth,
      visibleLanes,
      firstIndex: from,
      colors: v.palette.lanes,
      accent: v.palette.accent,
      dpr: scale,
      headRow,
      merges,
      offsetY: (from - v.first) * rowHeight,
      wip,
    });
  }, []);

  const schedule = useCallback(() => {
    const v = view.current;
    if (v.frame !== 0) return;
    if (typeof requestAnimationFrame !== "function") {
      draw();
      return;
    }
    v.frame = requestAnimationFrame(draw);
  }, [draw]);

  // Scroll and resize of the scroll container.
  const { scrollElement } = props;
  useEffect(() => {
    if (!scrollElement) return;
    const v = view.current;
    scrollElement.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(() => {
      v.dirty = true;
      schedule();
    });
    observer.observe(scrollElement);
    return () => {
      scrollElement.removeEventListener("scroll", schedule);
      observer.disconnect();
      if (v.frame !== 0 && typeof cancelAnimationFrame === "function")
        cancelAnimationFrame(v.frame);
      v.frame = 0;
    };
  }, [scrollElement, schedule]);

  // Data, geometry, theme or density changed: redraw in place.
  const { getRow, total, width, paddingStart, headId, visibleLanes, overflowing, wip } = props;
  useEffect(() => {
    view.current.dirty = true;
    schedule();
  }, [getRow, total, width, paddingStart, headId, visibleLanes, wip, palette, dpr, schedule]);

  return (
    <canvas
      ref={canvasRef}
      className={overflowing ? `${styles.canvas} ${styles.canvasOverflow}` : styles.canvas}
      data-overflowing={overflowing || undefined}
      aria-hidden="true"
    />
  );
});
