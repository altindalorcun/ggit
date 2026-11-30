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
});
