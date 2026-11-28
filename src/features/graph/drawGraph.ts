import type { GraphRow } from "../../ipc/bindings/GraphRow";

/** The 2D-context surface `drawGraph` uses; a real `CanvasRenderingContext2D` satisfies it. */
export type GraphContext = Pick<
  CanvasRenderingContext2D,
  | "setTransform"
  | "clearRect"
  | "beginPath"
  | "moveTo"
  | "lineTo"
  | "bezierCurveTo"
  | "arc"
  | "stroke"
  | "fill"
  | "lineWidth"
  | "lineCap"
  | "strokeStyle"
  | "fillStyle"
  | "globalCompositeOperation"
> & { canvas: { width: number; height: number } };

export interface DrawGraphOptions {
  rowHeight: number;
  laneWidth: number;
  /** Absolute row index of `rows[0]` (used to locate `headRow`). */
  firstIndex: number;
  /** Lane palette, indexed by `GraphRow.color` / `Edge.color`. */
  colors: string[];
  dpr: number;
  /** Absolute row index of the HEAD commit, ringed with `accent`. */
  headRow?: number;
  /** Ring color for the HEAD node (`--accent`). */
  accent?: string;
  /** CSS-pixel y of `rows[0]`'s top edge on the canvas (default 0). */
  offsetY?: number;
  /**
   * Aligned with `rows`: true for merge commits (>= 2 parents), drawn hollow. Taken from
   * the commit's parents, not its edges: a merge whose other parent is outside the walk
   * has no merge edge but is still a merge.
   */
  merges?: readonly boolean[];
  /**
   * Number of lanes the column can show. Nodes and edge endpoints in lanes beyond it are
   * clamped to the last visible lane (default: unlimited).
   */
  visibleLanes?: number;
}

/** Horizontal inset of lane 0 inside the graph column (half of its 12px slack). */
export const GRAPH_PADDING = 6;
export const NODE_RADIUS = 4;
const LINE_WIDTH = 2;
const HOLLOW_LINE_WIDTH = 1.5;
const HEAD_RING_RADIUS = 6.5;
const HEAD_RING_WIDTH = 1.5;
const TAU = Math.PI * 2;

/** Center x of `lane` in CSS pixels. */
export function laneX(lane: number, laneWidth: number): number {
  return GRAPH_PADDING + lane * laneWidth + laneWidth / 2;
}

/**
 * Draws `rows` (one per consecutive commit row, `undefined` = not loaded yet) onto
 * `ctx`. Each edge runs from its row's center line to the next row's: straight for
 * a lane continuing down, a vertical-tangent cubic for lanes that change. Lines are
 * batched per color; nodes are drawn last so they sit on top. Pure: no DOM access.
 */
export function drawGraph(
  ctx: GraphContext,
  rows: readonly (GraphRow | undefined)[],
  opts: DrawGraphOptions,
): void {
  const {
    rowHeight,
    laneWidth,
    firstIndex,
    colors,
    dpr,
    headRow,
    accent,
    offsetY = 0,
    merges,
    visibleLanes = Infinity,
  } = opts;
  const laneAt = (lane: number) => laneX(Math.min(lane, visibleLanes - 1), laneWidth);
  const half = rowHeight / 2;
  const bend = rowHeight * 0.55;
  const color = (i: number) => colors[i % colors.length] ?? "";

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.lineCap = "round";
  ctx.lineWidth = LINE_WIDTH;

  // Edges, one path per color.
  for (let c = 0; c < colors.length; c++) {
    let started = false;
    for (let k = 0; k < rows.length; k++) {
      const row = rows[k];
      if (!row) continue;
      const y1 = offsetY + k * rowHeight + half;
      const y2 = y1 + rowHeight;
      for (const e of row.edges) {
        if (e.color % colors.length !== c) continue;
        if (!started) {
          ctx.beginPath();
          started = true;
        }
        const x1 = laneAt(e.fromLane);
        const x2 = laneAt(e.toLane);
        ctx.moveTo(x1, y1);
        if (x1 === x2) ctx.lineTo(x2, y2);
        else ctx.bezierCurveTo(x1, y1 + bend, x2, y2 - bend, x2, y2);
      }
    }
    if (started) {
      ctx.strokeStyle = color(c);
      ctx.stroke();
    }
  }

  // Nodes.
  for (let k = 0; k < rows.length; k++) {
    const row = rows[k];
    if (!row) continue;
    const x = laneAt(row.lane);
    const y = offsetY + k * rowHeight + half;
    const fill = color(row.color);

    if (headRow === firstIndex + k && accent) {
      // Punch the lines out around the node, then ring it: a target, not a blob.
      ctx.beginPath();
      ctx.arc(x, y, HEAD_RING_RADIUS, 0, TAU);
      ctx.globalCompositeOperation = "destination-out";
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.lineWidth = HEAD_RING_WIDTH;
      ctx.strokeStyle = accent;
      ctx.stroke();
    }

    ctx.beginPath();
    if (merges?.[k]) {
      // Hollow: clear the lines inside (the row's own background shows), then outline.
      ctx.arc(x, y, NODE_RADIUS - HOLLOW_LINE_WIDTH / 2, 0, TAU);
      ctx.globalCompositeOperation = "destination-out";
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.lineWidth = HOLLOW_LINE_WIDTH;
      ctx.strokeStyle = fill;
      ctx.stroke();
    } else {
      ctx.arc(x, y, NODE_RADIUS, 0, TAU);
      ctx.fillStyle = fill;
      ctx.fill();
    }
  }
}
