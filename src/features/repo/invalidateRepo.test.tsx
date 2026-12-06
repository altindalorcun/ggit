import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { GraphPage } from "../../ipc/bindings/GraphPage";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import { getGraphPage, getRefs } from "../../ipc/repo";
import { GraphView } from "../graph/GraphView";
import { useSelection } from "../graph/selection";
import { graphGenerationOf, markRefsFresh, resetRepoGenerations } from "./generation";
import { invalidateRepo } from "./invalidateRepo";

vi.mock("../../ipc/repo", () => ({
  getGraphPage: vi.fn(),
  getRefs: vi.fn(),
  findCommitRow: vi.fn(async () => ({ row: null, graphGeneration: 0 })),
}));

const REPO = "/r/inv";

function row(index: number, label: string): GraphPageRow {
  return {
    index,
    commit: {
      id: `c${index}x`.padEnd(40, "0"),
      shortId: `c${index}`.padEnd(7, "0"),
      parents: [],
      summary: `${label} ${index}`,
      authorName: "Ada",
      authorEmail: "ada@example.com",
      authorTime: 1_700_000_000,
    },
    graph: { lane: 0, color: 0, edges: [] },
  };
}

function pageOf(label: string, graphGeneration: number, total = 30): GraphPage {
  return {
    total,
    maxLanes: 1,
    graphGeneration,
    rows: Array.from({ length: total }, (_, i) => row(i, label)),
  };
}

const tab: RepoTab = { id: `tab:${REPO}`, repoId: REPO, path: REPO, name: "inv" };

/** The graph generations that cached pages are keyed by. */
const cachedGenerations = () => [
  ...new Set(
    queryClient
      .getQueryCache()
      .findAll({ queryKey: ["graph", REPO] })
      .map((q) => q.queryKey[2]),
  ),
];

/** Fetches of page 0 (a small repository also fetches page 1 before its size is known). */
const firstPageFetches = () => vi.mocked(getGraphPage).mock.calls.filter((c) => c[1] === 0).length;

function renderGraph() {
  return render(
    <QueryClientProvider client={queryClient}>
      <GraphView tab={tab} />
    </QueryClientProvider>,
  );
}

const sizes = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
};

describe("invalidateRepo and graph generations", () => {
  beforeAll(async () => {
    await initI18n("en-US");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 560,
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 900,
    });
  });

  afterAll(() => {
    for (const [key, descriptor] of Object.entries(sizes)) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
    }
  });

  beforeEach(() => {
    queryClient.clear();
    resetRepoGenerations();
    useSelection.setState({ selectedByTab: {} });
    vi.mocked(getGraphPage).mockReset();
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue({
      head: { kind: "branch", name: "main", target: row(0, "x").commit.id },
      local: [],
      remotes: [],
      tags: [],
      stashes: [],
      operation: "none",
      conflictedCount: 0,
    });
  });

  it("replaces graph pages under the new generation after a refs event", async () => {
    vi.mocked(getGraphPage).mockResolvedValue(pageOf("Old", 1));
    renderGraph();
    await screen.findByText("Old 0");
    expect(cachedGenerations()).toEqual([1]);
    expect(getRefs).toHaveBeenCalledTimes(1);

    const pending: ((page: GraphPage) => void)[] = [];
    vi.mocked(getGraphPage).mockImplementation(
      () =>
        new Promise<GraphPage>((resolve) => {
          pending.push(resolve);
        }),
    );
    act(() =>
      invalidateRepo(REPO, { refs: true, worktree: true, config: false, graphGeneration: 2 }),
    );
    expect(graphGenerationOf(REPO)).toBe(2);
    // The old rows stay on screen (no skeleton flash) while the new generation loads.
    await waitFor(() => expect(firstPageFetches()).toBe(2));
    expect(screen.getByText("Old 0")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    act(() => pending.forEach((deliver) => deliver(pageOf("New", 2))));
    expect(await screen.findByText("New 0")).toBeInTheDocument();
    expect(screen.queryByText("Old 0")).not.toBeInTheDocument();
    expect(cachedGenerations()).toEqual([2]);
    await waitFor(() => expect(getRefs).toHaveBeenCalledTimes(2));
  });

  it("never touches graph queries on a worktree-only event", async () => {
    vi.mocked(getGraphPage).mockResolvedValue(pageOf("Old", 1));
    renderGraph();
    await screen.findByText("Old 0");
    queryClient.setQueryData(["status", REPO], { entries: [] });
    queryClient.setQueryData(["worktreeDiff", REPO, "a.txt", "unstaged"], { hunks: [] });
    queryClient.setQueryData(["status", "/r/other"], { entries: [] });

    act(() =>
      invalidateRepo(REPO, { refs: false, worktree: true, config: false, graphGeneration: 1 }),
    );

    expect(queryClient.getQueryState(["status", REPO])?.isInvalidated).toBe(true);
    expect(
      queryClient.getQueryState(["worktreeDiff", REPO, "a.txt", "unstaged"])?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(["status", "/r/other"])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(["graph", REPO, 1, 0])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(["refs", REPO])?.isInvalidated).toBe(false);
    expect(cachedGenerations()).toEqual([1]);
    expect(firstPageFetches()).toBe(1);
  });

  it("refreshes open conflicts with the worktree and the operation state with the refs", () => {
    queryClient.setQueryData(["conflict", REPO, "a.txt"], { path: "a.txt" });
    queryClient.setQueryData(["operationState", REPO], { operation: "merging" });
    act(() => invalidateRepo(REPO, { worktree: true }));
    expect(queryClient.getQueryState(["conflict", REPO, "a.txt"])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["operationState", REPO])?.isInvalidated).toBe(false);

    // Even when the refs themselves were already read fresh after the write.
    queryClient.setQueryData(["refs", REPO], { local: [] });
    markRefsFresh(REPO, 9);
    act(() => invalidateRepo(REPO, { refs: true, generation: 9 }));
    expect(queryClient.getQueryState(["operationState", REPO])?.isInvalidated).toBe(true);
  });

  it("refreshes the branch divergence with the refs, and skips refs already read fresh", () => {
    queryClient.setQueryData(["refs", REPO], { local: [] });
    queryClient.setQueryData(["divergence", REPO], new Map());
    act(() => invalidateRepo(REPO, { worktree: true }));
    expect(queryClient.getQueryState(["divergence", REPO])?.isInvalidated).toBe(false);

    act(() => invalidateRepo(REPO, { refs: true, generation: 4 }));
    expect(queryClient.getQueryState(["refs", REPO])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["divergence", REPO])?.isInvalidated).toBe(true);

    // A write read the refs right after its generation-6 run returned.
    queryClient.setQueryData(["refs", REPO], { local: [] });
    markRefsFresh(REPO, 6);
    act(() => invalidateRepo(REPO, { refs: true, generation: 6 }));
    expect(queryClient.getQueryState(["refs", REPO])?.isInvalidated).toBe(false);
    act(() => invalidateRepo(REPO, { refs: true, generation: 7 }));
    expect(queryClient.getQueryState(["refs", REPO])?.isInvalidated).toBe(true);
  });

  it("ignores an out-of-order refs event older than the pages", async () => {
    vi.mocked(getGraphPage).mockResolvedValue(pageOf("Old", 3));
    renderGraph();
    await screen.findByText("Old 0");
    expect(graphGenerationOf(REPO)).toBe(3);

    act(() =>
      invalidateRepo(REPO, { refs: true, worktree: false, config: false, graphGeneration: 2 }),
    );

    expect(graphGenerationOf(REPO)).toBe(3);
    expect(cachedGenerations()).toEqual([3]);
    await new Promise((r) => setTimeout(r, 20));
    expect(firstPageFetches()).toBe(1);
  });

  it("adopts a newer generation from a page response without fetching the page twice", async () => {
    vi.mocked(getGraphPage).mockResolvedValue(pageOf("Old", 5));
    renderGraph();
    await screen.findByText("Old 0");
    expect(graphGenerationOf(REPO)).toBe(5);
    await new Promise((r) => setTimeout(r, 20));
    expect(firstPageFetches()).toBe(1);
    expect(cachedGenerations()).toEqual([5]);
    expect(screen.getByText("Old 0")).toBeInTheDocument();
  });

  it("refetches a page whose generation is below the current one", async () => {
    const answers = [pageOf("Old", 1), pageOf("Stale", 1)];
    vi.mocked(getGraphPage).mockImplementation(async (_id, start) =>
      start === 0 ? (answers.shift() ?? pageOf("New", 2)) : pageOf("Other", 1),
    );
    renderGraph();
    await screen.findByText("Old 0");
    act(() =>
      invalidateRepo(REPO, { refs: true, worktree: false, config: false, graphGeneration: 2 }),
    );
    expect(await screen.findByText("New 0")).toBeInTheDocument();
    expect(firstPageFetches()).toBe(3);
  });
});
