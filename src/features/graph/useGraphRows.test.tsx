import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../../app/queryClient";
import type { GraphPage } from "../../ipc/bindings/GraphPage";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import { getGraphPage } from "../../ipc/repo";
import { resetRepoGenerations } from "../repo/generation";
import { invalidateRepo } from "../repo/invalidateRepo";
import { GRAPH_PAGE_SIZE, useGraphRows } from "./useGraphRows";

vi.mock("../../ipc/repo", () => ({ getGraphPage: vi.fn() }));

const REPO = "/r/rows";
/** Two pages: rows 0–499 and 500–599. */
const TOTAL = GRAPH_PAGE_SIZE + 100;

function row(index: number, label: string): GraphPageRow {
  return {
    index,
    commit: {
      id: `${label}-${index}`,
      shortId: `${index}`,
      parents: [],
      summary: `${label} ${index}`,
      authorName: "Ada",
      authorEmail: "ada@example.com",
      authorTime: 0,
    },
    // Each generation lays its lanes out differently.
    graph: { lane: label === "Old" ? 0 : 1, color: 0, edges: [] },
  };
}

function page(label: string, graphGeneration: number, start: number, maxLanes: number): GraphPage {
  const end = Math.min(TOTAL, start + GRAPH_PAGE_SIZE);
  const rows: GraphPageRow[] = [];
  for (let i = start; i < end; i++) rows.push(row(i, label));
  return { total: TOTAL, maxLanes, graphGeneration, rows };
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

describe("useGraphRows across graph generations", () => {
  beforeEach(() => {
    queryClient.clear();
    resetRepoGenerations();
    vi.mocked(getGraphPage).mockReset();
  });

  it("switches every row to the new generation at once, never mixing two layouts", async () => {
    vi.mocked(getGraphPage).mockImplementation(async (_id, start) => page("Old", 1, start, 1));
    const { result } = renderHook(() => useGraphRows(REPO), { wrapper });
    await waitFor(() => expect(result.current.getRow(550)?.commit.summary).toBe("Old 550"));
    expect(result.current.getRow(0)?.commit.summary).toBe("Old 0");

    // Under the new generation page 0 answers at once; page 1 takes its time.
    let deliverPage1: () => void = () => {};
    vi.mocked(getGraphPage).mockImplementation((_id, start) =>
      start === 0
        ? Promise.resolve(page("New", 2, 0, 3))
        : new Promise<GraphPage>((resolve) => {
            deliverPage1 = () => resolve(page("New", 2, start, 3));
          }),
    );
    act(() =>
      invalidateRepo(REPO, { refs: true, worktree: false, config: false, graphGeneration: 2 }),
    );
    await waitFor(() =>
      expect(vi.mocked(getGraphPage).mock.calls.filter((c) => c[1] === 0)).toHaveLength(2),
    );
    await new Promise((r) => setTimeout(r, 30));

    const rows = result.current;
    expect(rows.status).toBe("ready");
    expect(rows.getRow(0)?.commit.summary).toBe("Old 0");
    expect(rows.getRow(550)?.commit.summary).toBe("Old 550");
    expect(rows.maxLanes).toBe(1);
    expect(rows.generation).toBe(1);
    expect(rows.findIndex("Old-3")).toBe(3);
    expect(rows.findIndex("New-3")).toBeUndefined();

    act(() => deliverPage1());
    await waitFor(() => expect(result.current.getRow(0)?.commit.summary).toBe("New 0"));
    expect(result.current.getRow(550)?.commit.summary).toBe("New 550");
    expect(result.current.maxLanes).toBe(3);
    expect(result.current.generation).toBe(2);
    expect(result.current.findIndex("New-3")).toBe(3);
    expect(result.current.findIndex("Old-3")).toBeUndefined();
  });

  /** Loads generation 1 (Old) and returns once both pages are on screen. */
  async function loadOld() {
    vi.mocked(getGraphPage).mockImplementation(async (_id, start) => page("Old", 1, start, 1));
    const hook = renderHook(() => useGraphRows(REPO), { wrapper });
    await waitFor(() => expect(hook.result.current.getRow(550)?.commit.summary).toBe("Old 550"));
    return hook;
  }

  const raise = (graphGeneration: number) =>
    act(() =>
      invalidateRepo(REPO, { refs: true, worktree: false, config: false, graphGeneration }),
    );

  it("surfaces a failed refetch of a stale page instead of holding the old rows forever", async () => {
    const { result } = await loadOld();
    let page1Calls = 0;
    vi.mocked(getGraphPage).mockImplementation(async (_id, start) => {
      if (start === 0) return page("New", 2, 0, 3);
      page1Calls += 1;
      // First answer is from the older graph; its one refetch fails.
      if (page1Calls === 1) return page("Stale", 1, start, 1);
      throw { kind: "io", message: "disk on fire" };
    });
    raise(2);

    await waitFor(() => expect(result.current.error?.message).toBe("disk on fire"));
    expect(page1Calls).toBe(2);
    expect(result.current.status).toBe("ready");
    expect(result.current.generation).toBe(2);
    expect(result.current.getRow(0)?.commit.summary).toBe("New 0");
    // The failed page is left as a skeleton, never filled with the stale rows.
    expect(result.current.getRow(550)).toBeUndefined();
    expect(result.current.findIndex("Stale-550")).toBeUndefined();
  });

  it("shows the error state when page 0 of a new generation fails", async () => {
    const { result } = await loadOld();
    vi.mocked(getGraphPage).mockImplementation(async (_id, start) => {
      if (start === 0) throw { kind: "io", message: "disk on fire" };
      return page("New", 2, start, 3);
    });
    raise(2);

    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.error?.message).toBe("disk on fire");
    expect(result.current.generation).toBe(2);
    expect(result.current.getRow(0)).toBeUndefined();
    expect(result.current.getRow(550)?.commit.summary).toBe("New 550");
  });

  it("reads cached pages only when they belong to the generation on screen", async () => {
    const { result } = await loadOld();
    const cachedRow = (index: number, label: string, graphGeneration: number): GraphPage => ({
      total: TOTAL,
      maxLanes: 1,
      graphGeneration,
      rows: [row(index, label)],
    });
    // Pages 5 and 6 aren't observed; both sit in the cache under generation 1's key.
    queryClient.setQueryData(["graph", REPO, 1, 5], cachedRow(2500, "Older", 0));
    queryClient.setQueryData(["graph", REPO, 1, 6], cachedRow(3000, "Same", 1));

    expect(result.current.getRow(2500)).toBeUndefined();
    expect(result.current.findIndex("Older-2500")).toBeUndefined();
    expect(result.current.getRow(3000)?.commit.summary).toBe("Same 3000");
    expect(result.current.findIndex("Same-3000")).toBe(3000);
  });
});
