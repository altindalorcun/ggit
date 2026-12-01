import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import { findCommitRow, getGraphPage, getRefs, getStatus, planCheckout } from "../../ipc/repo";
import { useActionDialogs } from "../actions/dialogs";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { resetRepoGenerations } from "../repo/generation";
import { useSettings } from "../settings/store";
import { GraphView } from "./GraphView";
import { useSelection } from "./selection";

vi.mock("../../ipc/repo", () => ({
  findCommitRow: vi.fn(),
  getGraphPage: vi.fn(),
  getRefs: vi.fn(),
  getStatus: vi.fn(),
  planCheckout: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const sha = (i: number) => `c${i}x`.padEnd(40, "0");

function row(index: number): GraphPageRow {
  return {
    index,
    commit: {
      id: sha(index),
      shortId: sha(index).slice(0, 7),
      parents: [sha(index + 1)],
      summary: `Commit ${index}`,
      authorName: "Ada",
      authorEmail: "ada@example.com",
      authorTime: 1_700_000_000 - index * 60,
    },
    graph: { lane: 0, color: 0, edges: [] },
  };
}

const REFS: RefsSnapshot = {
  head: { kind: "branch", name: "main", target: sha(0) },
  local: [
    { name: "main", target: sha(0), upstream: null, isHead: true, ahead: null, behind: null },
  ],
  remotes: [
    { remote: "origin", branches: [{ name: "dev", fullName: "origin/dev", target: sha(1) }] },
  ],
  tags: [{ name: "v1", target: sha(2), annotated: false }],
  stashes: [],
  operation: "none",
  conflictedCount: 0,
};

const sizes = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
};

const rowOf = (text: string) => screen.getByText(text).closest<HTMLElement>('[role="row"]');

async function menuTitles(target: Element) {
  const user = userEvent.setup();
  await user.pointer({ keys: "[MouseRight]", target });
  const menu = await screen.findByRole("menu");
  const titles = within(menu)
    .getAllByRole("menuitem")
    .map((i) => i.textContent);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
  return titles;
}

describe("GraphView menus", () => {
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
    resetRepoGenerations();
    resetGitReadiness();
    useSelection.setState({ selectedByTab: {} });
    useActionDialogs.setState({ current: null });
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getGraphPage).mockImplementation(async (_id, start, count) => {
      const rows: GraphPageRow[] = [];
      for (let i = start; i < Math.min(50, start + count); i++) rows.push(row(i));
      return { total: 50, maxLanes: 1, rows, graphGeneration: 1 };
    });
    vi.mocked(getRefs).mockResolvedValue(REFS);
    vi.mocked(getStatus).mockResolvedValue({
      head: { kind: "branch", name: "main", target: sha(0) },
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      needsIndexRefresh: false,
      isClean: true,
    });
    vi.mocked(findCommitRow).mockResolvedValue({ row: null, graphGeneration: 1 });
    vi.mocked(planCheckout).mockReset();
  });

  function renderGraph() {
    render(
      <QueryClientProvider client={createQueryClient()}>
        <GraphView tab={TAB} />
      </QueryClientProvider>,
    );
  }

  it("offers the commit's Actions on a row", async () => {
    renderGraph();
    const commit = await screen.findByText("Commit 3");
    expect(await menuTitles(commit)).toEqual([
      "Check Out c3x0000 (Detached)",
      "Create Branch Here…",
      "Create Tag Here…",
    ]);
  });

  it("offers a ref label's own Actions on that label", async () => {
    renderGraph();
    await screen.findByText("Commit 2");
    const label = (text: string) => within(rowOf(text) ?? document.body);

    expect(await menuTitles(label("Commit 2").getByText("v1"))).toEqual([
      "Check Out v1 (Detached)",
      "Create Branch Here…",
      "Delete Tag v1",
    ]);
    expect(await menuTitles(label("Commit 1").getByText("origin/dev"))).toEqual([
      "Check Out origin/dev",
      "Merge origin/dev into main",
      "Create Branch Here…",
    ]);
    const main = await menuTitles(label("Commit 0").getByText("main"));
    expect(main[0]).toBe("Check Out mainmain is already checked out.");
    expect(main).toHaveLength(6);
  });

  it("runs a commit Action from the row menu", async () => {
    const user = userEvent.setup();
    vi.mocked(planCheckout).mockResolvedValue({ planId: "p", commands: [], risky: null });
    renderGraph();
    const commit = await screen.findByText("Commit 4");
    await user.pointer({ keys: "[MouseRight]", target: commit });
    const item = await screen.findByRole("menuitem", { name: /Check Out c4x0000/ });
    // Enabled once git is known to be ready.
    await waitFor(() => expect(item).not.toHaveAttribute("aria-disabled"));
    await user.click(item);
    await waitFor(() =>
      expect(planCheckout).toHaveBeenCalledWith("/r/a", { kind: "detached", oid: sha(4) }),
    );
  });
});
