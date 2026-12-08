import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Profiler } from "react";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { GraphPage } from "../../ipc/bindings/GraphPage";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import type { WorkingStatus } from "../../ipc/bindings/WorkingStatus";
import { findCommitRow, getGraphPage, getRefs, getStatus } from "../../ipc/repo";
import { resetRepoGenerations } from "../repo/generation";
import { formatDate } from "./formatDate";
import { graphColumnWidth, GraphView } from "./GraphView";
import { laneX } from "./drawGraph";
import { useGraphNav } from "./nav";
import { useSelection, WIP } from "./selection";

vi.mock("../../ipc/repo", () => ({
  getGraphPage: vi.fn(),
  getRefs: vi.fn(),
  findCommitRow: vi.fn(),
  getStatus: vi.fn(),
}));

const toast = vi.hoisted(() => vi.fn());
vi.mock("../../design/primitives", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toast,
}));

// Spy on the per-row formatter: it runs once per rendered row.
vi.mock("./formatDate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./formatDate")>();
  return { ...actual, formatDate: vi.fn(actual.formatDate) };
});

const VIEWPORT = 560; // 20 rows of 28px

function row(index: number): GraphPageRow {
  return {
    index,
    commit: {
      id: `c${index}x`.padEnd(40, "0"),
      shortId: `c${index}`.padEnd(7, "0"),
      parents: [`c${index + 1}x`.padEnd(40, "0")],
      summary: `Commit ${index}`,
      authorName: "Ada Lovelace",
      authorEmail: "ada@example.com",
      authorTime: 1_700_000_000 - index * 60,
    },
    graph: { lane: 0, color: 0, edges: [{ fromLane: 0, toLane: 0, color: 0, kind: "pass" }] },
  };
}

function mockRepo(total: number) {
  vi.mocked(getGraphPage).mockImplementation(async (_id, start, count) => {
    const end = Math.min(total, start + count);
    const rows: GraphPageRow[] = [];
    for (let i = start; i < end; i++) rows.push(row(i));
    const page: GraphPage = { total, maxLanes: total === 0 ? 0 : 1, rows, graphGeneration: 1 };
    return page;
  });
  const refs: RefsSnapshot = {
    head:
      total > 0
        ? { kind: "branch", name: "main", target: row(0).commit.id }
        : { kind: "unborn", name: "main" },
    local:
      total > 0
        ? [
            {
              name: "main",
              target: row(0).commit.id,
              upstream: null,
              isHead: true,
            },
          ]
        : [],
    remotes: [],
    tags: [],
    stashes: [],
    operation: "none",
    conflictedCount: 0,
  };
  vi.mocked(getRefs).mockResolvedValue(refs);
  vi.mocked(findCommitRow).mockImplementation(async (_id, commitId) => {
    const match = /^c(\d+)x/.exec(commitId);
    return { row: match ? Number(match[1]) : null, graphGeneration: 1 };
  });
}

/**
 * jsdom has no layout or element scrolling: give scroll containers a real scroll height
 * and make `scrollTo` move `scrollTop` and fire `scroll`, as a browser would.
 */
function enableScrolling(rows: number) {
  const scrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
  const scrollTo = vi.fn(function (this: HTMLElement, opts: ScrollToOptions) {
    this.scrollTop = opts.top ?? 0;
    fireEvent.scroll(this);
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get: () => rows * 28,
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: scrollTo });
  return {
    scrollTo,
    restore() {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
      if (scrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeight);
    },
  };
}

const CLEAN: WorkingStatus = {
  head: { kind: "branch", name: "main", target: null },
  upstream: null,
  staged: [],
  unstaged: [],
  untracked: [],
  conflicted: [],
  needsIndexRefresh: false,
  isClean: true,
};

const DIRTY: WorkingStatus = {
  ...CLEAN,
  staged: [{ path: "a.ts", oldPath: null, kind: "modified" }],
  unstaged: [
    { path: "a.ts", oldPath: null, kind: "modified" },
    { path: "b.ts", oldPath: null, kind: "deleted" },
  ],
  untracked: [{ path: "c.ts", oldPath: null, kind: "untracked" }],
  isClean: false,
};

const rowAt = (i: number) => screen.getByText(`Commit ${i}`).closest('[role="row"]');

function tab(path: string, repoId: string | null = path): RepoTab {
  return { id: `tab:${path}`, repoId, path, name: path.split("/").pop() ?? path };
}

function renderView(node: ReactNode) {
  const client = createQueryClient();
  const utils = render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  return {
    ...utils,
    rerenderView: (next: ReactNode) =>
      utils.rerender(<QueryClientProvider client={client}>{next}</QueryClientProvider>),
  };
}

const sizeDescriptors = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
};

describe("GraphView", () => {
  beforeAll(async () => {
    await initI18n("en-US");
    // jsdom has no layout: give every element a viewport-sized box for the virtualizer.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => VIEWPORT,
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 900,
    });
  });

  afterAll(() => {
    for (const [key, descriptor] of Object.entries(sizeDescriptors)) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
    }
  });

  beforeEach(() => {
    resetRepoGenerations();
    useSelection.setState({ selectedByTab: {} });
    vi.mocked(formatDate).mockClear();
    vi.mocked(getStatus).mockResolvedValue(CLEAN);
  });

  afterEach(() => {
    vi.mocked(getGraphPage).mockReset();
    vi.mocked(getRefs).mockReset();
    vi.mocked(findCommitRow).mockReset();
  });

  it("follows the banner's in-flight height without rendering the graph again", async () => {
    mockRepo(50);
    const commits = vi.fn();
    renderView(
      <div data-testid="host">
        <Profiler id="graph" onRender={commits}>
          <GraphView tab={tab("/r/a")} topInset={40} />
        </Profiler>
      </div>,
    );
    const host = screen.getByTestId("host");
    await screen.findByText("Commit 0");
    const content = screen.getByRole("grid", { name: "Commit graph" }).firstElementChild;
    // The rows are laid out for the settled inset; the live one is a transform on top of it.
    expect(content).toHaveStyle({
      transform: "translateY(calc(var(--banner-live-inset, 40px) - 40px))",
    });
    await act(async () => {});
    commits.mockClear();
    for (let h = 4; h <= 40; h += 4) {
      host.style.setProperty("--banner-live-inset", `${h}px`);
    }
    await act(async () => {});
    expect(host.style.getPropertyValue("--banner-live-inset")).toBe("40px");
    expect(commits).not.toHaveBeenCalled();
  });

  it("renders the summaries of the first page", async () => {
    mockRepo(1200);
    renderView(<GraphView tab={tab("/r/a")} />);

    expect(await screen.findByText("Commit 0")).toBeInTheDocument();
    expect(screen.getByText("Commit 5")).toBeInTheDocument();
    expect(getGraphPage).toHaveBeenCalledWith("/r/a", 0, 500);
    // Only the rows near the viewport are in the DOM.
    expect(screen.queryByText("Commit 400")).not.toBeInTheDocument();
    const grid = screen.getByRole("grid", { name: "Commit graph" });
    expect(grid).toHaveAttribute("aria-rowcount", "1200");
    // HEAD's branch badge sits on its commit.
    const first = screen.getAllByRole("row")[0];
    expect(within(first).getByText("main")).toBeInTheDocument();
  });

  it("names each commit row as one unit: subject, author, date, short id and ref names", async () => {
    mockRepo(20);
    vi.mocked(getRefs).mockResolvedValue({
      head: { kind: "branch", name: "main", target: row(0).commit.id },
      local: [
        { name: "main", target: row(0).commit.id, upstream: null, isHead: true },
        { name: "evil\u202Ename", target: row(0).commit.id, upstream: null, isHead: false },
      ],
      remotes: [],
      tags: [{ name: "v1.0", target: row(0).commit.id, annotated: false }],
      stashes: [],
      operation: "none",
      conflictedCount: 0,
    });
    renderView(<GraphView tab={tab("/r/a")} />);
    await screen.findByText("Commit 0");
    const date = formatDate(row(0).commit.authorTime, "en-US");
    await waitFor(() =>
      expect(rowAt(0)).toHaveAccessibleName(
        `Commit 0, Ada Lovelace, ${date}, c000000, main, evil\\u202ename, v1.0`,
      ),
    );
    expect(rowAt(0)?.getAttribute("aria-label")).not.toContain("\u202E");
    expect(rowAt(1)).toHaveAccessibleName(
      `Commit 1, Ada Lovelace, ${formatDate(row(1).commit.authorTime, "en-US")}, c100000`,
    );
    expect(screen.getByRole("row", { name: /^Commit 3, .*c300000$/ })).toBe(rowAt(3));
  });

  it("spells out hidden characters in a row's subject and author", async () => {
    mockRepo(3);
    const evil = row(0);
    evil.commit.summary = "Fix \u202Etxt.exe";
    evil.commit.authorName = "Ada\u200BLovelace";
    vi.mocked(getGraphPage).mockResolvedValue({
      total: 3,
      maxLanes: 1,
      rows: [evil, row(1), row(2)],
      graphGeneration: 1,
    });
    renderView(<GraphView tab={tab("/r/a")} />);
    await screen.findByText("Commit 1");
    const first = screen.getAllByRole("row")[0];
    await waitFor(() => expect(first).toHaveAttribute("aria-label"));
    const label = first?.getAttribute("aria-label") ?? "";
    expect(label).toContain("Fix \\u202etxt.exe, Ada\\u200bLovelace,");
    expect(label).not.toMatch(/[\u202E\u200B]/);
  });

  it("takes HEAD from the refs snapshot, not the tab", async () => {
    mockRepo(20);
    vi.mocked(getRefs).mockResolvedValue({
      head: { kind: "detached", target: row(3).commit.id },
      local: [],
      remotes: [],
      tags: [],
      stashes: [],
      operation: "none",
      conflictedCount: 0,
    });
    renderView(<GraphView tab={tab("/r/head")} />);
    await screen.findByText("Commit 0");
    await waitFor(() => expect(within(rowAt(3) as HTMLElement).getByText("HEAD")).toBeVisible());
    expect(within(rowAt(0) as HTMLElement).queryByText("HEAD")).not.toBeInTheDocument();
  });

  it("ignores a findCommitRow result older than the graph's generation", async () => {
    mockRepo(2000);
    const pages = vi.mocked(getGraphPage).getMockImplementation();
    vi.mocked(getGraphPage).mockImplementation(async (...args) => {
      const page = await pages?.(...args);
      if (!page) throw new Error("no page");
      return { ...page, graphGeneration: 2 };
    });
    vi.mocked(findCommitRow).mockResolvedValue({ row: 1500, graphGeneration: 1 });
    const scrolling = enableScrolling(2000);
    try {
      const a = tab("/r/stale-row");
      renderView(<GraphView tab={a} />);
      await screen.findByText("Commit 0");
      const scrolls = scrolling.scrollTo.mock.calls.length;
      act(() => useSelection.getState().select(a.id, row(1500).commit.id));
      await waitFor(() =>
        expect(findCommitRow).toHaveBeenCalledWith("/r/stale-row", row(1500).commit.id),
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(scrolling.scrollTo).toHaveBeenCalledTimes(scrolls);
      expect(screen.queryByText("Commit 1500")).not.toBeInTheDocument();
    } finally {
      scrolling.restore();
    }
  });

  it("moves aria-selected with the arrow keys", async () => {
    mockRepo(1200);
    const user = userEvent.setup();
    renderView(<GraphView tab={tab("/r/a")} />);
    await screen.findByText("Commit 0");

    const grid = screen.getByRole("grid");
    grid.focus();
    await user.keyboard("{ArrowDown}");
    expect(rowAt(0)).toHaveAttribute("aria-selected", "true");
    expect(rowAt(0)).toHaveAttribute("aria-rowindex", "1");

    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(rowAt(0)).toHaveAttribute("aria-selected", "false");
    expect(rowAt(2)).toHaveAttribute("aria-selected", "true");
    expect(useSelection.getState().selectedByTab["tab:/r/a"]).toBe(row(2).commit.id);
    expect(grid).toHaveAttribute("aria-activedescendant", rowAt(2)?.id);

    await user.keyboard("{ArrowUp}");
    expect(rowAt(1)).toHaveAttribute("aria-selected", "true");
  });

  it("selects a row on pointer down", async () => {
    mockRepo(50);
    renderView(<GraphView tab={tab("/r/a")} />);
    const target = (await screen.findByText("Commit 3")).closest('[role="row"]');
    if (!target) throw new Error("row not found");
    fireEvent.pointerDown(target, { button: 0 });
    expect(target).toHaveAttribute("aria-selected", "true");
  });

  it("keeps each tab's selection across tab switches", async () => {
    mockRepo(50);
    const user = userEvent.setup();
    const a = tab("/r/a");
    const b = tab("/r/b");
    const { rerenderView } = renderView(<GraphView key={a.id} tab={a} />);
    await screen.findByText("Commit 0");
    screen.getByRole("grid").focus();
    await user.keyboard("{ArrowDown}{ArrowDown}");

    rerenderView(<GraphView key={b.id} tab={b} />);
    await screen.findByText("Commit 0");
    expect(screen.getByText("Commit 1").closest('[role="row"]')).toHaveAttribute(
      "aria-selected",
      "false",
    );

    rerenderView(<GraphView key={a.id} tab={a} />);
    await waitFor(() =>
      expect(screen.getByText("Commit 1").closest('[role="row"]')).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
  });

  it("shows the empty state for a repository without commits", async () => {
    mockRepo(0);
    renderView(<GraphView tab={tab("/r/empty")} />);
    expect(await screen.findByText("No commits yet")).toBeInTheDocument();
    expect(screen.queryByRole("grid")).not.toBeInTheDocument();
  });

  it("shows the empty state in Turkish", async () => {
    mockRepo(0);
    const i18n = await initI18n("tr-TR");
    try {
      renderView(<GraphView tab={tab("/r/empty")} />);
      expect(await screen.findByText("Henüz commit yok")).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("waits for a restoring tab's repoId before querying", () => {
    mockRepo(10);
    renderView(<GraphView tab={tab("/r/a", null)} />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading commits");
    expect(getGraphPage).not.toHaveBeenCalled();
  });

  it("shows load errors inline", async () => {
    vi.mocked(getGraphPage).mockRejectedValue({ kind: "io", message: "disk on fire" });
    vi.mocked(getRefs).mockResolvedValue({
      head: { kind: "unborn", name: "main" },
      local: [],
      remotes: [],
      tags: [],
      stashes: [],
      operation: "none",
      conflictedCount: 0,
    });
    renderView(<GraphView tab={tab("/r/a")} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("disk on fire");
  });

  it("retries a failed first page from the error state", async () => {
    vi.mocked(getGraphPage).mockRejectedValueOnce({ kind: "io", message: "disk on fire" });
    mockRepo(10);
    vi.mocked(getGraphPage).mockRejectedValueOnce({ kind: "io", message: "disk on fire" });
    const user = userEvent.setup();
    renderView(<GraphView tab={tab("/r/retry")} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("disk on fire");
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Commit 0")).toBeInTheDocument();
  });

  it("toasts a later error once, not again when the view remounts", async () => {
    toast.mockClear();
    mockRepo(10);
    vi.mocked(getRefs).mockRejectedValue({ kind: "io", message: "refs broke" });
    const { rerenderView } = renderView(<GraphView tab={tab("/r/once")} />);
    await screen.findByText("Commit 0");
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    rerenderView(<div />);
    rerenderView(<GraphView tab={tab("/r/once")} />);
    await screen.findByText("Commit 0");
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("re-renders only the rows that scroll into view, and fetches pages around them", async () => {
    mockRepo(100_000);
    renderView(<GraphView tab={tab("/r/big")} />);
    await screen.findByText("Commit 0");
    const initialRows = vi.mocked(formatDate).mock.calls.length;
    expect(initialRows).toBeGreaterThanOrEqual(20);

    const grid = screen.getByRole("grid");
    vi.mocked(formatDate).mockClear();
    act(() => {
      grid.scrollTop = 28 * 3;
      fireEvent.scroll(grid);
    });
    await screen.findByText("Commit 22");
    // A three-row scroll renders a handful of new rows, not the whole window again.
    expect(vi.mocked(formatDate).mock.calls.length).toBeLessThanOrEqual(6);

    act(() => {
      grid.scrollTop = 28 * 60_000;
      fireEvent.scroll(grid);
    });
    expect(await screen.findByText("Commit 60000")).toBeInTheDocument();
    // Visible page 120 plus one page on either side; nothing in between.
    expect(getGraphPage).toHaveBeenCalledWith("/r/big", 60_000, 500);
    expect(getGraphPage).toHaveBeenCalledWith("/r/big", 59_500, 500);
    expect(getGraphPage).toHaveBeenCalledWith("/r/big", 60_500, 500);
    expect(getGraphPage).not.toHaveBeenCalledWith("/r/big", 30_000, 500);
  });

  it("registers scrollToIndex for other features while mounted", async () => {
    mockRepo(1200);
    const { unmount } = renderView(<GraphView tab={tab("/r/a")} />);
    await screen.findByText("Commit 0");
    const grid = screen.getByRole("grid");
    // jsdom has no layout: the virtualizer clamps scroll targets to scrollHeight.
    Object.defineProperty(grid, "scrollHeight", { value: 1200 * 28 });
    const scrollTo = vi.fn((opts: ScrollToOptions) => {
      grid.scrollTop = opts.top ?? 0;
      fireEvent.scroll(grid);
    });
    grid.scrollTo = scrollTo as unknown as typeof grid.scrollTo;

    act(() => useGraphNav.getState().scrollToIndex(900));
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    expect(await screen.findByText("Commit 900")).toBeInTheDocument();

    unmount();
    expect(() => useGraphNav.getState().scrollToIndex(1)).not.toThrow();
  });

  it("reveals an external selection in an unloaded page and never reverts it", async () => {
    mockRepo(100_000);
    const scrolling = enableScrolling(100_000);
    try {
      const user = userEvent.setup();
      const a = tab("/r/a");
      renderView(<GraphView tab={a} />);
      await screen.findByText("Commit 0");
      screen.getByRole("grid").focus();
      // A keyboard jump to the last row leaves a pending move (its page isn't loaded)...
      await user.keyboard("{End}");
      // ...then another feature selects commit 60000 before that page arrives.
      act(() => useSelection.getState().select(a.id, row(60_000).commit.id));

      await waitFor(() =>
        expect(findCommitRow).toHaveBeenCalledWith("/r/a", row(60_000).commit.id),
      );
      await waitFor(() => expect(rowAt(60_000)).toHaveAttribute("aria-selected", "true"));
      // Centered: the row is in the middle of the rendered window, not at an edge.
      expect(scrolling.scrollTo).toHaveBeenCalled();
      expect(screen.getByText("Commit 59995")).toBeInTheDocument();
      expect(screen.getByText("Commit 60005")).toBeInTheDocument();

      // Pages keep arriving; the pending End move must not take the selection back.
      await new Promise((r) => setTimeout(r, 250));
      expect(useSelection.getState().selectedByTab[a.id]).toBe(row(60_000).commit.id);
      expect(rowAt(60_000)).toHaveAttribute("aria-selected", "true");
    } finally {
      scrolling.restore();
    }
  });

  it("scrolls to the selection when revisiting a tab whose page isn't cached", async () => {
    mockRepo(2000);
    const scrolling = enableScrolling(2000);
    try {
      const a = tab("/r/a");
      useSelection.setState({ selectedByTab: { [a.id]: row(1500).commit.id } });
      renderView(<GraphView tab={a} />);

      await waitFor(() => expect(findCommitRow).toHaveBeenCalledWith("/r/a", row(1500).commit.id));
      await waitFor(() => expect(rowAt(1500)).toHaveAttribute("aria-selected", "true"));
      expect(scrolling.scrollTo).toHaveBeenCalled();
      expect(screen.getByRole("grid")).toHaveAttribute("aria-activedescendant", rowAt(1500)?.id);
    } finally {
      scrolling.restore();
    }
  });

  it("rings the list on focus without an active row, and points activedescendant only at rendered rows", async () => {
    mockRepo(1200);
    const user = userEvent.setup();
    renderView(<GraphView tab={tab("/r/a")} />);
    await screen.findByText("Commit 0");
    const grid = screen.getByRole("grid");

    grid.focus();
    // Focus alone selects nothing: the list itself carries the ring (CSS keys off this).
    expect(grid).not.toHaveAttribute("data-active-rendered");
    expect(grid).not.toHaveAttribute("aria-activedescendant");
    expect(useSelection.getState().selectedByTab["tab:/r/a"] ?? null).toBeNull();

    await user.keyboard("{ArrowDown}");
    expect(grid).toHaveAttribute("data-active-rendered", "true");
    expect(grid).toHaveAttribute("aria-activedescendant", rowAt(0)?.id);
    expect(document.getElementById(grid.getAttribute("aria-activedescendant") ?? "")).toBe(
      rowAt(0),
    );

    // Scroll the active row out of the rendered window: no dangling reference.
    act(() => {
      grid.scrollTop = 28 * 700;
      fireEvent.scroll(grid);
    });
    await screen.findByText("Commit 700");
    expect(grid).not.toHaveAttribute("aria-activedescendant");
    expect(grid).not.toHaveAttribute("data-active-rendered");
  });

  it("exposes four columns with aria-colindex, the graph column hidden, skeleton rows alike", async () => {
    mockRepo(100_000);
    renderView(<GraphView tab={tab("/r/a")} />);
    await screen.findByText("Commit 0");
    const grid = screen.getByRole("grid");
    expect(grid).toHaveAttribute("aria-colcount", "4");

    const loaded = rowAt(0);
    if (!loaded) throw new Error("row not found");
    const cells = within(loaded as HTMLElement).getAllByRole("gridcell");
    expect(cells.map((c) => c.getAttribute("aria-colindex"))).toEqual(["1", "2", "3", "4"]);
    expect(loaded.firstElementChild).toHaveAttribute("aria-hidden", "true");

    // Jump far: rows render as skeletons before their page arrives.
    vi.mocked(getGraphPage).mockImplementation(() => new Promise(() => {}));
    act(() => {
      grid.scrollTop = 28 * 50_000;
      fireEvent.scroll(grid);
    });
    const skeleton = await waitFor(() => {
      const busy = grid.querySelector('[role="row"][aria-busy="true"]');
      if (!busy) throw new Error("no skeleton row yet");
      return busy as HTMLElement;
    });
    expect(
      within(skeleton)
        .getAllByRole("gridcell")
        .map((c) => c.getAttribute("aria-colindex")),
    ).toEqual(["1", "2", "3", "4"]);
  });

  describe("WIP row", () => {
    const wipRow = () => screen.queryByRole("row", { name: /Uncommitted changes/ });

    it("shows the WIP row only when the working tree is dirty", async () => {
      mockRepo(50);
      vi.mocked(getStatus).mockResolvedValue(CLEAN);
      const { unmount } = renderView(<GraphView tab={tab("/r/clean")} />);
      await screen.findByText("Commit 0");
      await waitFor(() => expect(getStatus).toHaveBeenCalledWith("/r/clean"));
      expect(wipRow()).not.toBeInTheDocument();
      expect(screen.getByRole("grid")).toHaveAttribute("aria-rowcount", "50");
      unmount();

      vi.mocked(getStatus).mockResolvedValue(DIRTY);
      renderView(<GraphView tab={tab("/r/dirty")} />);
      const wip = await screen.findByRole("row", { name: /Uncommitted changes/ });
      // Unstaged counts untracked files too.
      expect(wip).toHaveTextContent("3 unstaged");
      expect(wip).toHaveTextContent("1 staged");
      expect(wip).toHaveAttribute("aria-rowindex", "1");
      expect(screen.getByRole("grid")).toHaveAttribute("aria-rowcount", "51");
    });

    it("sits above HEAD's row without changing commit row indices", async () => {
      mockRepo(50);
      vi.mocked(getStatus).mockResolvedValue(DIRTY);
      renderView(<GraphView tab={tab("/r/a")} />);
      await screen.findByRole("row", { name: /Uncommitted changes/ });
      const rows = screen.getAllByRole("row");
      expect(rows[0]).toBe(wipRow());
      expect(rows[1]).toBe(rowAt(0));
      expect(rowAt(0)).toHaveAttribute("aria-rowindex", "2");
      // Commit rows keep their commit-index ids (findIndex / findCommitRow answers).
      expect(rowAt(3)?.id).toMatch(/-3$/);
    });

    it("selects WIP on pointer down and moves between it and the commits with the keys", async () => {
      mockRepo(50);
      vi.mocked(getStatus).mockResolvedValue(DIRTY);
      const user = userEvent.setup();
      const a = tab("/r/a");
      renderView(<GraphView tab={a} />);
      const wip = await screen.findByRole("row", { name: /Uncommitted changes/ });
      fireEvent.pointerDown(wip, { button: 0 });
      expect(useSelection.getState().selectedByTab[a.id]).toBe(WIP);
      expect(wip).toHaveAttribute("aria-selected", "true");
      expect(findCommitRow).not.toHaveBeenCalled();

      const grid = screen.getByRole("grid");
      grid.focus();
      await user.keyboard("{ArrowDown}");
      expect(useSelection.getState().selectedByTab[a.id]).toBe(row(0).commit.id);
      expect(wip).toHaveAttribute("aria-selected", "false");
      expect(rowAt(0)).toHaveAttribute("aria-selected", "true");
      await user.keyboard("{ArrowDown}");
      expect(useSelection.getState().selectedByTab[a.id]).toBe(row(1).commit.id);
      await user.keyboard("{ArrowUp}{ArrowUp}");
      expect(useSelection.getState().selectedByTab[a.id]).toBe(WIP);
      expect(grid).toHaveAttribute("aria-activedescendant", wip.id);
      await user.keyboard("{End}");
      expect(useSelection.getState().selectedByTab[a.id]).toBe(row(49).commit.id);
      await user.keyboard("{Home}");
      expect(useSelection.getState().selectedByTab[a.id]).toBe(WIP);
    });

    /** Records the WIP drawing: arcs and lines made while the dash is on. */
    function recordWip() {
      const dashed: { name: string; args: number[] }[] = [];
      let dash = false;
      const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
        this: HTMLCanvasElement,
      ) {
        const rec =
          (name: string) =>
          (...args: number[]) => {
            if (dash) dashed.push({ name, args });
          };
        return {
          canvas: this,
          setTransform() {},
          clearRect() {
            dashed.length = 0;
          },
          beginPath() {},
          moveTo: rec("moveTo"),
          lineTo: rec("lineTo"),
          bezierCurveTo: rec("bezierCurveTo"),
          arc: rec("arc"),
          stroke() {},
          fill() {},
          setLineDash(segments: number[]) {
            dash = segments.length > 0;
          },
        } as unknown as RenderingContext;
      } as typeof HTMLCanvasElement.prototype.getContext);
      return { dashed, restore: () => spy.mockRestore() };
    }

    /** A repository whose HEAD is commit row `headRow` (other branches are newer). */
    function mockHeadAt(total: number, headRow: number) {
      mockRepo(total);
      vi.mocked(getRefs).mockResolvedValue({
        head: { kind: "branch", name: "topic", target: row(headRow).commit.id },
        local: [
          {
            name: "topic",
            target: row(headRow).commit.id,
            upstream: null,
            isHead: true,
          },
        ],
        remotes: [],
        tags: [],
        stashes: [],
        operation: "none",
        conflictedCount: 0,
      });
    }

    it("puts the WIP node in HEAD's lane when HEAD is the top commit", async () => {
      mockRepo(50);
      vi.mocked(getStatus).mockResolvedValue(DIRTY);
      const canvas = recordWip();
      try {
        renderView(<GraphView tab={tab("/r/top")} />);
        await screen.findByRole("row", { name: /Uncommitted changes/ });
        await waitFor(() =>
          expect(canvas.dashed).toContainEqual({
            name: "arc",
            args: [laneX(0, 14), 14, 4, 0, Math.PI * 2],
          }),
        );
        const cell = screen.getByRole("row", { name: /Uncommitted changes/ }).firstElementChild;
        expect(cell).toHaveStyle({ width: `${graphColumnWidth(1)}px` });
      } finally {
        canvas.restore();
      }
    });

    it("gives the WIP node a free lane and ends its connector at HEAD's row when HEAD is lower", async () => {
      mockHeadAt(50, 5);
      vi.mocked(getStatus).mockResolvedValue(DIRTY);
      const canvas = recordWip();
      try {
        renderView(<GraphView tab={tab("/r/lower")} />);
        await screen.findByRole("row", { name: /Uncommitted changes/ });
        // maxLanes is 1: the free lane is lane 1, and the column grows by one lane.
        await waitFor(() =>
          expect(canvas.dashed).toContainEqual({
            name: "arc",
            args: [laneX(1, 14), 14, 4, 0, Math.PI * 2],
          }),
        );
        const curve = canvas.dashed.find((c) => c.name === "bezierCurveTo");
        // HEAD is display row 6: the curve ends in its node (lane 0, row center).
        expect(curve?.args.slice(4)).toEqual([laneX(0, 14), 6 * 28 + 14]);
        const cell = screen.getByRole("row", { name: /Uncommitted changes/ }).firstElementChild;
        expect(cell).toHaveStyle({ width: `${graphColumnWidth(1) + 14}px` });
        expect(findCommitRow).not.toHaveBeenCalled();
      } finally {
        canvas.restore();
      }
    });

    it("resolves HEAD's row with findCommitRow when its page isn't loaded", async () => {
      mockHeadAt(2000, 1500);
      vi.mocked(getStatus).mockResolvedValue(DIRTY);
      const canvas = recordWip();
      try {
        renderView(<GraphView tab={tab("/r/far")} />);
        await screen.findByRole("row", { name: /Uncommitted changes/ });
        await waitFor(() =>
          expect(findCommitRow).toHaveBeenCalledWith("/r/far", row(1500).commit.id),
        );
        // The free lane, never lane 0; the connector runs down it past the viewport.
        await waitFor(() =>
          expect(canvas.dashed).toContainEqual({
            name: "arc",
            args: [laneX(1, 14), 14, 4, 0, Math.PI * 2],
          }),
        );
        expect(canvas.dashed.some((c) => c.args[0] === laneX(0, 14))).toBe(false);
        const down = canvas.dashed.filter((c) => c.name === "lineTo");
        expect(down.length).toBeGreaterThan(0);
        expect(Math.max(...down.map((c) => c.args[1] ?? 0))).toBeGreaterThanOrEqual(VIEWPORT);
      } finally {
        canvas.restore();
      }
    });

    it("shows the WIP row in a repository without commits", async () => {
      mockRepo(0);
      vi.mocked(getStatus).mockResolvedValue(DIRTY);
      renderView(<GraphView tab={tab("/r/fresh")} />);
      expect(await screen.findByRole("row", { name: /Uncommitted changes/ })).toBeInTheDocument();
      expect(screen.queryByText("No commits yet")).not.toBeInTheDocument();
    });
  });
});
