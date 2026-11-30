import { QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { GraphPage } from "../../ipc/bindings/GraphPage";
import { getGraphPage } from "../../ipc/repo";
import { summaryFor } from "../../test/summary";
import { useCommitDraft } from "../changes/commitDraft";
import { GraphView } from "../graph/GraphView";
import { useSelection } from "../graph/selection";
import { useSidebar } from "../sidebar/store";
import { closeRepositoryTab } from "./useOpenRepository";

vi.mock("../../ipc/repo", () => ({
  getGraphPage: vi.fn(),
  getRefs: vi.fn(async () => ({ local: [], remotes: [], tags: [], stashes: [] })),
  findCommitRow: vi.fn(async () => ({ row: null, graphGeneration: 1 })),
  closeRepository: vi.fn(async () => undefined),
  openRepository: vi.fn(),
  pickDirectory: vi.fn(),
}));

const page = (summary: string): GraphPage => ({
  total: 1,
  maxLanes: 1,
  graphGeneration: 1,
  rows: [
    {
      index: 0,
      commit: {
        id: "a".repeat(40),
        shortId: "aaaaaaa",
        parents: [],
        summary,
        authorName: "A",
        authorEmail: "a@example.com",
        authorTime: 0,
      },
      graph: { lane: 0, color: 0, edges: [] },
    },
  ],
});

const cachedSummary = () =>
  queryClient.getQueryData<GraphPage>(["graph", "/r/x", 1, 0])?.rows[0].commit.summary;

describe("closing a repository tab", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    vi.mocked(getGraphPage).mockReset();
    queryClient.clear();
    useTabs.setState({ tabs: [], activeId: null, restoring: false });
  });

  it("refetches page 0 on reopen and clears selection and filter for the tab", async () => {
    let build = "old build";
    vi.mocked(getGraphPage).mockImplementation(async () => page(build));
    useTabs.getState().openTab(summaryFor("/r/x"));
    const tab = useTabs.getState().tabs[0];
    useSelection.getState().select(tab.id, "a".repeat(40));
    useSidebar.getState().setFilter(tab.id, "feat");
    useCommitDraft.getState().update("/r/x", { summary: "half-written" });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <GraphView tab={tab} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(cachedSummary()).toBe("old build"));
    view.unmount();

    expect(closeRepositoryTab(tab.id)).toBe(true);
    expect(queryClient.getQueryCache().findAll()).toHaveLength(0);
    expect(useSelection.getState().selectedByTab[tab.id]).toBeUndefined();
    expect(useSidebar.getState().filterByTab[tab.id]).toBeUndefined();
    expect(useCommitDraft.getState().drafts["/r/x"]).toBeUndefined();

    build = "new build";
    const before = vi.mocked(getGraphPage).mock.calls.length;
    useTabs.getState().openTab(summaryFor("/r/x"));
    render(
      <QueryClientProvider client={queryClient}>
        <GraphView tab={useTabs.getState().tabs[0]} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(cachedSummary()).toBe("new build"));
    expect(vi.mocked(getGraphPage).mock.calls.length).toBeGreaterThan(before);
    expect(vi.mocked(getGraphPage).mock.calls[before]?.[1]).toBe(0);
  });
});
