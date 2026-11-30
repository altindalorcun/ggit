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
