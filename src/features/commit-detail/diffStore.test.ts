import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSelection } from "../graph/selection";
import { leaveDiff, leaveTabDiff, useDiffView } from "./diffStore";
import type { LeaveGuard } from "./diffStore";

const A = { tabId: "tab:a", commitId: "WIP", path: "a.txt", conflict: true as const };
const B = { ...A, path: "b.txt" };

/** A guard that holds every leave, keeping what it was asked to run. */
function holding() {
  const held: (() => void)[] = [];
  const guard = vi.fn<LeaveGuard>((proceed) => {
    held.push(proceed);
    return false;
  });
  return { guard, held };
}

describe("diff store leave guard", () => {
  beforeEach(() => {
    useDiffView.setState({ open: A, guard: null });
    useSelection.setState({ selectedByTab: { "tab:a": "WIP", "tab:b": "WIP" } });
  });

  it("opens and closes at once without a guard", () => {
    useDiffView.getState().openDiff(B);
    expect(useDiffView.getState().open).toBe(B);
    useDiffView.getState().close();
    expect(useDiffView.getState().open).toBeNull();
  });

  it("asks the guard before another file opens, and opens it once agreed", () => {
    const { guard, held } = holding();
    useDiffView.getState().setGuard(guard);
    useDiffView.getState().openDiff(B);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(useDiffView.getState().open).toBe(A);
    held[0]();
    expect(useDiffView.getState().open).toBe(B);
  });

  it("asks the guard before closing", () => {
    const { guard, held } = holding();
    useDiffView.getState().setGuard(guard);
    useDiffView.getState().close();
    expect(useDiffView.getState().open).toBe(A);
    held[0]();
    expect(useDiffView.getState().open).toBeNull();
  });

  it("does not ask when the same file opens again, or a guard lets go at once", () => {
    const guard = vi.fn<LeaveGuard>(() => true);
    useDiffView.getState().setGuard(guard);
    useDiffView.getState().openDiff({ ...A });
    expect(guard).not.toHaveBeenCalled();
    useDiffView.getState().openDiff(B);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(useDiffView.getState().open).toBe(B);
  });

  it("leaveTabDiff asks only for the tab whose view is open; leaveDiff with nothing open runs", () => {
    const { guard, held } = holding();
    useDiffView.getState().setGuard(guard);
    const other = vi.fn();
    leaveTabDiff("tab:b", other);
    expect(other).toHaveBeenCalledTimes(1);
    const mine = vi.fn();
    leaveTabDiff("tab:a", mine);
    expect(mine).not.toHaveBeenCalled();
    held[0]();
    expect(mine).toHaveBeenCalledTimes(1);

    useDiffView.setState({ open: null });
    const free = vi.fn();
    leaveDiff(free);
    expect(free).toHaveBeenCalledTimes(1);
  });

  it("selecting another commit in the view's tab waits for the guard", () => {
    const { guard, held } = holding();
    useDiffView.getState().setGuard(guard);
    useSelection.getState().select("tab:a", "c0ffee");
    expect(useSelection.getState().selectedByTab["tab:a"]).toBe("WIP");
    held[0]();
    expect(useSelection.getState().selectedByTab["tab:a"]).toBe("c0ffee");
    // Another tab's selection, or the same commit again, never asks.
    useSelection.getState().select("tab:b", "beef");
    useSelection.getState().select("tab:a", "c0ffee");
    expect(guard).toHaveBeenCalledTimes(1);
    expect(useSelection.getState().selectedByTab["tab:b"]).toBe("beef");
  });
});
