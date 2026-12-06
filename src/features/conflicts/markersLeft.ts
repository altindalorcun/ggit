import type { QueryClient } from "@tanstack/react-query";
import { conflictQuery } from "./useConflict";

/** Most files read for markers before a selection's Mark Resolved; the rest go unchecked. */
export const MAX_MARKER_CHECKS = 50;

/** What a Mark Resolved of some conflicted files would stage in conflict markers. */
export interface MarkersLeft {
  /** Files that still have marker lines. */
  files: number;
  /** Their marker lines, all told. */
  markers: number;
  /** Files not read: past `MAX_MARKER_CHECKS`, or unreadable. */
  unchecked: number;
}

/**
 * Reads the first `MAX_MARKER_CHECKS` of `paths` (through the conflict query, so a fresh
 * cached read is reused) and counts what still has conflict markers.
 */
export async function markersLeftIn(
  client: QueryClient,
  repoId: string,
  paths: readonly string[],
): Promise<MarkersLeft> {
  const checked = paths.slice(0, MAX_MARKER_CHECKS);
  const counts = await Promise.all(
    checked.map((path) =>
      client.fetchQuery(conflictQuery(repoId, path)).then(
        (file) => file.markerCount,
        () => null,
      ),
    ),
  );
  const left: MarkersLeft = { files: 0, markers: 0, unchecked: paths.length - checked.length };
  for (const count of counts) {
    if (count === null) left.unchecked++;
    else if (count > 0) {
      left.files++;
      left.markers += count;
    }
  }
  return left;
}

/** Whether Mark Resolved should ask first. */
export const shouldAsk = (left: MarkersLeft) => left.files > 0 || left.unchecked > 0;
