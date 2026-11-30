import { describe, expect, it } from "vitest";
import { rowMap, wipNodeFor } from "./wipRow";

describe("rowMap", () => {
  it("is the identity without a WIP row", () => {
    const map = rowMap(50, false);
    expect(map.offset).toBe(0);
    expect(map.count).toBe(50);
    expect(map.toDisplay(0)).toBe(0);
    expect(map.toDisplay(49)).toBe(49);
    expect(map.fromDisplay(0)).toBe(0);
    expect(map.fromDisplay(7)).toBe(7);
    expect(map.commitRange(0, 19)).toEqual([0, 19]);
  });

  it("puts the WIP row at display row 0 and shifts every commit row down by one", () => {
    const map = rowMap(50, true);
    expect(map.offset).toBe(1);
    expect(map.count).toBe(51);
    expect(map.fromDisplay(0)).toBe("wip");
    expect(map.fromDisplay(1)).toBe(0);
    expect(map.fromDisplay(50)).toBe(49);
    expect(map.toDisplay(0)).toBe(1);
    expect(map.toDisplay(49)).toBe(50);
    // Round trip: commit indices (findIndex, findCommitRow, pages) never change.
    for (const i of [0, 1, 17, 49]) expect(map.fromDisplay(map.toDisplay(i))).toBe(i);
  });

  it("maps a rendered display range to the commit rows it shows", () => {
    expect(rowMap(50, true).commitRange(0, 20)).toEqual([0, 19]);
    expect(rowMap(50, true).commitRange(5, 25)).toEqual([4, 24]);
    // Only the WIP row rendered (an empty repository): no commit rows, clamped to 0.
    expect(rowMap(0, true).commitRange(0, 0)).toEqual([0, 0]);
  });

  it("shows only the WIP row in a repository without commits", () => {
    const map = rowMap(0, true);
    expect(map.count).toBe(1);
    expect(map.fromDisplay(0)).toBe("wip");
  });
});

describe("wipNodeFor", () => {
  it("sits in HEAD's lane when HEAD is the newest commit (display row 1)", () => {
    const node = wipNodeFor({ maxLanes: 3, head: { row: 1, lane: 2, color: 5 } });
    expect(node).toEqual({ lane: 2, free: false, color: 5, head: { row: 1, lane: 2 } });
  });

  it("takes a free lane right of every lane when another branch is newer than HEAD", () => {
    // HEAD is commit row 5, display row 6.
    const node = wipNodeFor({ maxLanes: 3, head: { row: 6, lane: 0, color: 0 } });
    expect(node).toEqual({ lane: 3, free: true, color: 0, head: { row: 6, lane: 0 } });
  });

  it("keeps the free lane while HEAD's row is unresolved, never falling back to lane 0", () => {
    const node = wipNodeFor({ maxLanes: 2, head: "pending" });
    expect(node).toEqual({ lane: 2, free: true, color: 2, head: "pending" });
  });

  it("puts the free lane just right of the visible lanes when lanes overflow", () => {
    expect(wipNodeFor({ maxLanes: 20, head: { row: 9, lane: 4, color: 4 } }).lane).toBe(12);
  });

  it("draws only the ring when there is no HEAD commit", () => {
    expect(wipNodeFor({ maxLanes: 0, head: null })).toEqual({
      lane: 0,
      free: false,
      color: 0,
      head: null,
    });
  });
});
