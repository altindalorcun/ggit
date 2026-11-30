import { MAX_VISIBLE_LANES } from "./drawGraph";
import type { WipNode } from "./drawGraph";

/**
 * Display rows vs commit rows of the graph grid.
 *
 * With the WIP row shown it is display row 0, and commit row `i` is display row `i + 1`.
 * Everything indexed by commit row (graph pages, `getRow`, `findIndex`, `findCommitRow`,
 * the selection's located index, pending keyboard moves) stays in commit space; only the
 * virtualizer, the canvas and `aria-rowindex` count display rows.
 */
export interface RowMap {
  /** Display rows before commit row 0: 1 with the WIP row, else 0. */
  offset: 0 | 1;
  /** Display rows in total. */
  count: number;
  toDisplay(commitIndex: number): number;
  /** The commit row at `display`, or `"wip"` for the WIP row. */
  fromDisplay(display: number): number | "wip";
  /** Commit rows covered by the display rows `first..last` (clamped to row 0). */
  commitRange(first: number, last: number): [number, number];
}

export function rowMap(total: number, wip: boolean): RowMap {
  const offset = wip ? 1 : 0;
  return {
    offset,
    count: total + offset,
    toDisplay: (commitIndex) => commitIndex + offset,
    fromDisplay: (display) => (display < offset ? "wip" : display - offset),
    commitRange: (first, last) => [Math.max(0, first - offset), Math.max(0, last - offset)],
  };
}

/** HEAD as the WIP row needs it: display row, lane and color (lane/color once loaded). */
export type WipHead = { row: number; lane: number | null; color: number | null } | "pending" | null;

/**
 * Where the WIP node sits and how it joins HEAD:
 * - HEAD is the newest commit (display row 1): in HEAD's lane, straight down to it;
 * - otherwise (another branch is newer, or HEAD's row isn't resolved yet): in a free
 *   lane right of every lane, so its connector never runs over another commit;
 * - no HEAD commit (no commits yet): the ring alone.
 */
export function wipNodeFor({ maxLanes, head }: { maxLanes: number; head: WipHead }): WipNode {
  if (head === null) return { lane: 0, free: false, color: 0, head: null };
  if (head !== "pending" && head.row === 1 && head.lane !== null) {
    return {
      lane: head.lane,
      free: false,
      color: head.color ?? head.lane,
      head: { row: 1, lane: head.lane },
    };
  }
  const lane = Math.min(maxLanes, MAX_VISIBLE_LANES);
  if (head === "pending") return { lane, free: true, color: lane, head };
  return { lane, free: true, color: head.color ?? lane, head: { row: head.row, lane: head.lane } };
}

/** The free lane takes one more lane of graph column. */
export function wipExtraLanes(node: WipNode | null): number {
  return node?.free ? 1 : 0;
}
