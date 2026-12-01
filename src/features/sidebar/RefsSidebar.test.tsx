import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { findCommitRow, getGraphPage, getRefs } from "../../ipc/repo";
import { GraphView } from "../graph/GraphView";
import { useSelection } from "../graph/selection";
import { RefsSidebar } from "./RefsSidebar";
import { SIDEBAR_STORAGE_KEY, useSidebar } from "./store";

vi.mock("../../ipc/repo", () => ({
  getRefs: vi.fn(),
  getGraphPage: vi.fn(),
  findCommitRow: vi.fn(),
}));
// Row Actions follow git's readiness.
vi.mock("../../ipc/commands", () => ({
  appInfo: vi.fn(async () => ({
    appVersion: "0.1.0",
    gitStatus: "ready",
    gitVersion: "2.47.0",
    platform: "macos",
  })),
  reprobeGit: vi.fn(),
}));

const sha = (n: number) => `c${n}x`.padEnd(40, "0");

const REFS: RefsSnapshot = {
  head: { kind: "branch", name: "main", target: sha(0) },
  local: [
    {
      name: "main",
      target: sha(0),
      upstream: "origin/main",
      isHead: true,
      ahead: null,
      behind: null,
    },
    {
      name: "feature/sidebar",
      target: sha(60_000),
      upstream: null,
      isHead: false,
      ahead: null,
      behind: null,
    },
  ],
  remotes: [
    {
      remote: "origin",
      branches: [
        { name: "HEAD", fullName: "origin/HEAD", target: sha(0) },
        { name: "main", fullName: "origin/main", target: sha(0) },
        { name: "release", fullName: "origin/release", target: sha(3) },
      ],
    },
  ],
  tags: [{ name: "v0.1.0", target: sha(5), annotated: true }],
  stashes: [{ index: 0, message: "On main: try the sidebar", target: sha(90) }],
  operation: "none",
  conflictedCount: 0,
};

function tab(path: string): RepoTab {
  return { id: `tab:${path}`, repoId: path, path, name: path.split("/").pop() ?? path };
}

function renderWithClient(node: ReactNode) {
  const client = createQueryClient();
  const utils = render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  return {
    ...utils,
    rerenderWithClient: (next: ReactNode) =>
      utils.rerender(<QueryClientProvider client={client}>{next}</QueryClientProvider>),
  };
}

const section = (name: RegExp) => screen.getByRole("group", { name });
const querySection = (name: RegExp) => screen.queryByRole("group", { name });

describe("RefsSidebar", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    localStorage.clear();
    useSidebar.setState({ collapsed: {}, filterByTab: {} });
    useSelection.setState({ selectedByTab: {} });
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue(REFS);
    vi.mocked(findCommitRow).mockReset();
  });

  it("lists local branches, remotes per remote, tags and stashes with counts", async () => {
    renderWithClient(<RefsSidebar tab={tab("/r/a")} />);
    const local = await screen.findByRole("group", { name: /Local/ });
    expect(within(local).getByText("2")).toBeInTheDocument();
    expect(within(local).getByRole("button", { name: /^main/ })).toHaveAccessibleName(
      "main, current branch",
    );
    expect(within(local).getByRole("button", { name: "feature/sidebar" })).toBeInTheDocument();

    // origin/HEAD is a pointer, not a branch.
    const remotes = section(/Remotes/);
    expect(within(remotes).getAllByText("2")[0]).toBeInTheDocument();
    expect(within(remotes).getByRole("button", { name: /^origin/ })).toBeInTheDocument();
    expect(within(remotes).getByRole("button", { name: "release" })).toBeInTheDocument();
    expect(within(remotes).queryByRole("button", { name: "HEAD" })).not.toBeInTheDocument();

    expect(within(section(/Tags/)).getByRole("button", { name: "v0.1.0" })).toBeInTheDocument();
  });

  it("shows stash messages without the reflog prefix, with the branch as secondary text", async () => {
    renderWithClient(<RefsSidebar tab={tab("/r/a")} />);
    const stashes = await screen.findByRole("group", { name: /Stashes/ });
    const row = within(stashes).getByRole("button", { name: /^try the sidebar/ });
    expect(row).toHaveTextContent("try the sidebar");
    expect(row).toHaveTextContent("main");
    expect(row).not.toHaveTextContent("On main:");
  });

  it("shows a muted none row for empty sections when not filtering", async () => {
    vi.mocked(getRefs).mockResolvedValue({ ...REFS, tags: [], stashes: [] });
    renderWithClient(<RefsSidebar tab={tab("/r/a")} />);
    const tags = await screen.findByRole("group", { name: /Tags/ });
    expect(within(tags).getByText("None")).toBeInTheDocument();
    expect(within(section(/Stashes/)).getByText("None")).toBeInTheDocument();
  });

  it("filter hides non-matching refs and hides sections with zero matches", async () => {
    const user = userEvent.setup();
    renderWithClient(<RefsSidebar tab={tab("/r/a")} />);
    await screen.findByRole("group", { name: /Local/ });

    await user.type(screen.getByRole("searchbox", { name: /Filter/ }), "SIDE");

    const local = section(/Local/);
    expect(within(local).getByRole("button", { name: "feature/sidebar" })).toBeInTheDocument();
    expect(within(local).queryByRole("button", { name: /^main/ })).not.toBeInTheDocument();
    expect(within(local).getByText("1")).toBeInTheDocument();
    // The stash message matches too (case-insensitive substring).
    expect(
      within(section(/Stashes/)).getByRole("button", { name: /^try the sidebar/ }),
    ).toBeVisible();
    // No matches: the whole section is hidden, header included.
    expect(querySection(/Remotes/)).not.toBeInTheDocument();
    expect(querySection(/Tags/)).not.toBeInTheDocument();
    expect(screen.queryByText("None")).not.toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.getByRole("searchbox", { name: /Filter/ })).toHaveValue("");
    expect(section(/Tags/)).toBeInTheDocument();
  });

  it("keeps a separate, unpersisted filter per tab", async () => {
    const user = userEvent.setup();
    const { rerenderWithClient } = renderWithClient(<RefsSidebar key="a" tab={tab("/r/a")} />);
    await screen.findByRole("group", { name: /Local/ });
    await user.type(screen.getByRole("searchbox", { name: /Filter/ }), "v0");

    rerenderWithClient(<RefsSidebar key="b" tab={tab("/r/b")} />);
    expect(await screen.findByRole("searchbox", { name: /Filter/ })).toHaveValue("");

    rerenderWithClient(<RefsSidebar key="a" tab={tab("/r/a")} />);
    expect(screen.getByRole("searchbox", { name: /Filter/ })).toHaveValue("v0");
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY) ?? "").not.toContain("v0");
  });

  it("collapses a section and persists that per section", async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithClient(<RefsSidebar tab={tab("/r/a")} />);
    const tags = await screen.findByRole("group", { name: /Tags/ });
    const header = within(tags).getByRole("button", { name: /Tags/ });
    expect(header).toHaveAttribute("aria-expanded", "true");

    await user.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    await waitFor(() =>
      expect(within(tags).queryByRole("button", { name: "v0.1.0" })).not.toBeInTheDocument(),
    );
    expect(JSON.parse(localStorage.getItem(SIDEBAR_STORAGE_KEY) ?? "{}")).toMatchObject({
      state: { collapsed: { tags: true } },
    });

    unmount();
    renderWithClient(<RefsSidebar tab={tab("/r/b")} />);
    const again = await screen.findByRole("group", { name: /Tags/ });
    expect(within(again).getByRole("button", { name: /Tags/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(within(section(/Local/)).getByRole("button", { name: /Local/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  describe("with the graph mounted", () => {
    const sizes = {
      clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
      clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
      scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
    };

    beforeAll(() => {
      Object.defineProperty(HTMLElement.prototype, "clientHeight", {
        configurable: true,
        get: () => 560,
      });
      Object.defineProperty(HTMLElement.prototype, "clientWidth", {
        configurable: true,
        get: () => 900,
      });
      // jsdom does not scroll: give the graph a scroll height and make scrollTo move it.
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
        configurable: true,
        get: () => 100_000 * 28,
      });
      Object.defineProperty(HTMLElement.prototype, "scrollTo", {
        configurable: true,
        value(this: HTMLElement, opts: ScrollToOptions) {
          this.scrollTop = opts.top ?? 0;
          fireEvent.scroll(this);
        },
      });
    });

    afterAll(() => {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
      for (const [key, descriptor] of Object.entries(sizes)) {
        if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
      }
    });

    it("clicking a branch calls findCommitRow and selects the commit", async () => {
      const user = userEvent.setup();
      const row = (index: number): GraphPageRow => ({
        index,
        commit: {
          id: sha(index),
          shortId: `c${index}`.padEnd(7, "0"),
          parents: [sha(index + 1)],
          summary: `Commit ${index}`,
          authorName: "Ada",
          authorEmail: "ada@example.com",
          authorTime: 1_700_000_000 - index,
        },
        graph: { lane: 0, color: 0, edges: [] },
      });
      vi.mocked(getGraphPage).mockImplementation(async (_id, start, count) => {
        const rows: GraphPageRow[] = [];
        for (let i = start; i < Math.min(100_000, start + count); i++) rows.push(row(i));
        return { total: 100_000, maxLanes: 1, rows, graphGeneration: 1 };
      });
      vi.mocked(findCommitRow).mockImplementation(async (_id, id) => ({
        row: id === sha(60_000) ? 60_000 : null,
        graphGeneration: 1,
      }));
      const t = tab("/r/a");
      renderWithClient(
        <>
          <RefsSidebar tab={t} />
          <GraphView tab={t} />
        </>,
      );
      expect(await screen.findByText("Commit 0")).toBeInTheDocument();

      // The branch tip sits in a page that has not been loaded.
      await user.click(await screen.findByRole("button", { name: "feature/sidebar" }));

      expect(useSelection.getState().selectedByTab[t.id]).toBe(sha(60_000));
      await waitFor(() => expect(findCommitRow).toHaveBeenCalledWith("/r/a", sha(60_000)));
      const selected = await screen.findByText("Commit 60000");
      await waitFor(() =>
        expect(selected.closest('[role="row"]')).toHaveAttribute("aria-selected", "true"),
      );
      expect(screen.getByRole("button", { name: "feature/sidebar" })).toHaveAttribute(
        "aria-current",
        "true",
      );
    });
  });

  it("waits for a restoring tab's repoId before querying", () => {
    act(() => {
      renderWithClient(<RefsSidebar tab={{ ...tab("/r/a"), repoId: null }} />);
    });
    expect(getRefs).not.toHaveBeenCalled();
  });
});
