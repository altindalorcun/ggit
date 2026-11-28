import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import type { GraphRow } from "../../ipc/bindings/GraphRow";
import { drawGraph } from "./drawGraph";
import styles from "./GraphView.module.css";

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
}

/**
 * One canvas for the whole graph column. It lives inside the scrolled content and
 * covers the viewport plus one viewport above and below, so native scrolling moves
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
    const { scrollElement, total, rowHeight, laneWidth, width, paddingStart, getRow, headId } =
      latest.current;
    const canvas = canvasRef.current;
    if (!canvas || !scrollElement) return;
    const viewportRows = Math.ceil(scrollElement.clientHeight / rowHeight);
    if (viewportRows === 0) return;
    const windowRows = viewportRows * 3 + 2;
    const scrollRow = Math.max(0, Math.floor((scrollElement.scrollTop - paddingStart) / rowHeight));
    const margin = Math.floor(viewportRows / 2);
    const end = v.first + windowRows;
    const outside =
      v.first < 0 ||
      v.rows !== windowRows ||
      (v.first > 0 && scrollRow - v.first < margin) ||
      (end < total && end - (scrollRow + viewportRows) < margin);
    if (!outside && !v.dirty) return;

    if (outside) v.first = Math.max(0, scrollRow - viewportRows);
    v.rows = windowRows;
    v.dirty = false;

    const cssHeight = windowRows * rowHeight;
    const backingWidth = Math.round(width * v.dpr);
    const backingHeight = Math.round(cssHeight * v.dpr);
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
    let headRow: number | undefined;
    for (let i = from; i <= to; i++) {
      const row = getRow(i);
      rows.push(row?.graph);
      if (row && row.commit.id === headId) headRow = i;
    }
    drawGraph(ctx, rows, {
      rowHeight,
      laneWidth,
      firstIndex: from,
      colors: v.palette.lanes,
      accent: v.palette.accent,
      dpr: v.dpr,
      headRow,
      offsetY: (from - v.first) * rowHeight,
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
  const { getRow, total, width, paddingStart, headId } = props;
  useEffect(() => {
    view.current.dirty = true;
    schedule();
  }, [getRow, total, width, paddingStart, headId, palette, dpr, schedule]);

  return <canvas ref={canvasRef} className={styles.canvas} aria-hidden="true" />;
});
