import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDiffView } from "../commit-detail/diffStore";
import type { LeaveGuard } from "../commit-detail/diffStore";
import { MERGETOOL_REQUEST_TTL_MS, openInMergetool, useMergetoolRequest } from "./mergetool";

const TAB = "tab:a";

describe("mergetool requests", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useDiffView.setState({ open: null, guard: null });
    useMergetoolRequest.setState({ request: null });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens the file's Conflict View and asks it to start the tool, for a short while", () => {
    openInMergetool(TAB, "f");
    expect(useDiffView.getState().open).toMatchObject({ tabId: TAB, path: "f", conflict: true });
    expect(useMergetoolRequest.getState().request).toEqual({ tabId: TAB, path: "f" });
    vi.advanceTimersByTime(MERGETOOL_REQUEST_TTL_MS);
    expect(useMergetoolRequest.getState().request).toBeNull();
  });

  it("lapses once another file, the graph or another tab shows instead", () => {
    openInMergetool(TAB, "f");
    useDiffView.getState().openDiff({ tabId: TAB, commitId: "WIP", path: "g", conflict: true });
    expect(useMergetoolRequest.getState().request).toBeNull();

    openInMergetool(TAB, "f");
    useDiffView.getState().close();
    expect(useMergetoolRequest.getState().request).toBeNull();
  });

  it("is made only once an open view with unsaved text lets go", () => {
    useDiffView.setState({ open: { tabId: TAB, commitId: "WIP", path: "g", conflict: true } });
    const held: (() => void)[] = [];
    const guard: LeaveGuard = (proceed) => {
      held.push(proceed);
      return false;
    };
    useDiffView.getState().setGuard(guard);
    openInMergetool(TAB, "f");
    expect(useMergetoolRequest.getState().request).toBeNull();
    held[0]();
    expect(useMergetoolRequest.getState().request).toEqual({ tabId: TAB, path: "f" });
  });
});
