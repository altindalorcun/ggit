import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { GraphPage } from "../../ipc/bindings/GraphPage";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { getGraphPage, getRefs } from "../../ipc/repo";
import { formatDate } from "./formatDate";
import { GraphView } from "./GraphView";
import { useGraphNav } from "./nav";
import { useSelection } from "./selection";

vi.mock("../../ipc/repo", () => ({
  getGraphPage: vi.fn(),
  getRefs: vi.fn(),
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
      id: `c${index}`.padEnd(40, "0"),
      shortId: `c${index}`.padEnd(7, "0"),
      parents: [`c${index + 1}`.padEnd(40, "0")],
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
    const page: GraphPage = { total, maxLanes: total === 0 ? 0 : 1, rows };
    return page;
  });
  const refs: RefsSnapshot = {
    local:
      total > 0 ? [{ name: "main", target: row(0).commit.id, upstream: null, isHead: true }] : [],
    remotes: [],
    tags: [],
    stashes: [],
  };
  vi.mocked(getRefs).mockResolvedValue(refs);
}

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
    useSelection.setState({ selectedByTab: {} });
    vi.mocked(formatDate).mockClear();
  });

  afterEach(() => {
    vi.mocked(getGraphPage).mockReset();
    vi.mocked(getRefs).mockReset();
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

  it("moves aria-selected with the arrow keys", async () => {
    mockRepo(1200);
    const user = userEvent.setup();
    renderView(<GraphView tab={tab("/r/a")} />);
    await screen.findByText("Commit 0");

    const grid = screen.getByRole("grid");
    grid.focus();
    await user.keyboard("{ArrowDown}");
    const rowAt = (i: number) => screen.getByText(`Commit ${i}`).closest('[role="row"]');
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
    vi.mocked(getRefs).mockResolvedValue({ local: [], remotes: [], tags: [], stashes: [] });
    renderView(<GraphView tab={tab("/r/a")} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("disk on fire");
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
});
