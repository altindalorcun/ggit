import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isMac } from "../design/platform";
import { useCommandLog } from "../features/command-log/store";
import { useDiffView } from "../features/commit-detail/diffStore";
import { resetGitReadiness } from "../features/git/useGitReady";
import { useSelection } from "../features/graph/selection";
import { appInfo } from "../ipc/commands";
import { summaryFor } from "../test/summary";
import { initI18n } from "../i18n";
import { AppShell } from "./AppShell";
import { createQueryClient } from "./queryClient";
import { useTabs } from "./store/tabs";

vi.mock("../design/platform", () => ({ isMac: vi.fn(() => false) }));
vi.mock("../ipc/commands", () => ({
  appInfo: vi.fn(async () => ({
    appVersion: "0.1.0",
    gitStatus: "ready",
    gitVersion: "2.47.0",
    platform: "macos",
  })),
  reprobeGit: vi.fn(),
}));
vi.mock("../ipc/repo", () => ({
  getGraphPage: vi.fn(async () => ({ total: 0, maxLanes: 0, rows: [] })),
  getRefs: vi.fn(async () => ({ local: [], remotes: [], tags: [], stashes: [] })),
  findCommitRow: vi.fn(async () => ({ row: null, graphGeneration: 1 })),
  getCommitDetail: vi.fn(() => new Promise(() => {})),
  getFileDiff: vi.fn(async () => ({
    path: "src/a.ts",
    binary: false,
    tooLarge: false,
    truncated: false,
    submodule: false,
    noNewlineAtEof: { old: false, new: false },
    hunks: [
      {
        header: "@@ -1 +1 @@",
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: [{ kind: "add", oldNo: null, newNo: 1, text: "hello diff", highlights: [] }],
      },
    ],
  })),
}));

function renderShell() {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <AppShell />
    </QueryClientProvider>,
  );
}

describe("AppShell", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    useTabs.setState({ tabs: [], activeId: null, restoring: false });
    useCommandLog.setState({ entries: [], open: false });
    useDiffView.setState({ open: null });
    useSelection.setState({ selectedByTab: {} });
    resetGitReadiness();
  });

  afterEach(() => {
    vi.mocked(isMac).mockReset();
    vi.mocked(isMac).mockReturnValue(false);
  });

  it("shows the Welcome Screen and no sidebar when no tabs are open", () => {
    renderShell();
    expect(screen.getByRole("heading", { name: "Welcome to ggit" })).toBeInTheDocument();
    expect(screen.queryByTestId("sidebar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("detail")).not.toBeInTheDocument();
    expect(screen.getByTestId("toolbar")).toBeInTheDocument();
    expect(screen.getByTestId("main")).toBeInTheDocument();
  });

  it("shows sidebar and detail once a Repository Tab is open", () => {
    act(() => {
      useTabs.getState().openTab(summaryFor("/work/ggit"));
    });
    renderShell();
    expect(screen.getByTestId("sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("detail")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "ggit" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("heading", { name: "Welcome to ggit" })).not.toBeInTheDocument();
  });

  it("shows the active tab's commit graph in the main region", async () => {
    act(() => {
      useTabs.getState().openTab(summaryFor("/work/ggit"));
    });
    renderShell();
    const main = screen.getByTestId("main");
    expect(main).toContainElement(screen.getByTestId("graph-view"));
    // The mocked repository has no commits.
    expect(await screen.findByText("No commits yet")).toBeInTheDocument();
  });

  it("tells the repository view when git is missing", async () => {
    vi.mocked(appInfo).mockResolvedValueOnce({
      appVersion: "0.1.0",
      gitStatus: "missing",
      gitVersion: null,
      platform: "macos",
    });
    act(() => {
      useTabs.getState().openTab(summaryFor("/work/ggit"));
    });
    renderShell();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Git was not found. ggit needs Git installed.");
    expect(screen.getByTestId("main")).toContainElement(alert);
  });

  it("toggles the Command Log from the toolbar button", async () => {
    const user = userEvent.setup();
    renderShell();
    const toggle = screen.getByRole("button", { name: "Command Log" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("command-log")).not.toBeInTheDocument();

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("command-log")).toBeInTheDocument();
  });

  it("toggles the Command Log with Ctrl+J off macOS", async () => {
    vi.mocked(isMac).mockReturnValue(false);
    const user = userEvent.setup();
    renderShell();
    await user.keyboard("{Control>}j{/Control}");
    expect(useCommandLog.getState().open).toBe(true);
    await user.keyboard("{Meta>}j{/Meta}");
    expect(useCommandLog.getState().open).toBe(true);
  });

  it("toggles the Command Log with Cmd+J on macOS", async () => {
    vi.mocked(isMac).mockReturnValue(true);
    const user = userEvent.setup();
    renderShell();
    await user.keyboard("{Meta>}j{/Meta}");
    expect(useCommandLog.getState().open).toBe(true);
    await user.keyboard("{Meta>}j{/Meta}");
    expect(useCommandLog.getState().open).toBe(false);
  });

  it("insets the toolbar for the traffic lights on macOS only", () => {
    vi.mocked(isMac).mockReturnValue(true);
    const { unmount } = renderShell();
    expect(screen.getByTestId("toolbar")).toHaveAttribute("data-platform", "mac");
    unmount();
    vi.mocked(isMac).mockReturnValue(false);
    renderShell();
    expect(screen.getByTestId("toolbar")).not.toHaveAttribute("data-platform", "mac");
  });

  describe("diff view", () => {
    const COMMIT = "c".repeat(40);

    function openDiff(tabId: string) {
      act(() => {
        useSelection.getState().select(tabId, COMMIT);
        useDiffView.getState().openDiff({ tabId, commitId: COMMIT, path: "src/a.ts" });
      });
    }

    it("shows the diff over the graph, keeping the graph mounted, and Esc returns", async () => {
      const tabId = useTabs.getState().openTab(summaryFor("/work/ggit"));
      renderShell();
      const graph = screen.getByTestId("graph-view");
      openDiff(tabId);

      expect(await screen.findByText("hello diff")).toBeInTheDocument();
      expect(screen.getByTestId("main")).toContainElement(screen.getByTestId("diff-view"));
      expect(screen.getByTestId("graph-view")).toBe(graph);
      expect(graph.parentElement).toHaveAttribute("inert");

      await userEvent.setup().keyboard("{Escape}");
      expect(screen.queryByTestId("diff-view")).not.toBeInTheDocument();
      expect(screen.getByTestId("graph-view")).toBe(graph);
      expect(graph.parentElement).not.toHaveAttribute("inert");
      expect(useSelection.getState().selectedByTab[tabId]).toBe(COMMIT);
    });

    it("closes the diff when switching tabs", async () => {
      const first = useTabs.getState().openTab(summaryFor("/work/one"));
      const second = useTabs.getState().openTab(summaryFor("/work/two"));
      act(() => useTabs.getState().activate(first));
      renderShell();
      openDiff(first);
      expect(await screen.findByTestId("diff-view")).toBeInTheDocument();

      act(() => useTabs.getState().activate(second));
      expect(screen.queryByTestId("diff-view")).not.toBeInTheDocument();
      expect(useDiffView.getState().open).toBeNull();

      act(() => useTabs.getState().activate(first));
      expect(screen.queryByTestId("diff-view")).not.toBeInTheDocument();
    });

    it("closes the diff when another commit is selected", async () => {
      const tabId = useTabs.getState().openTab(summaryFor("/work/ggit"));
      renderShell();
      openDiff(tabId);
      expect(await screen.findByTestId("diff-view")).toBeInTheDocument();
      act(() => useSelection.getState().select(tabId, "d".repeat(40)));
      expect(screen.queryByTestId("diff-view")).not.toBeInTheDocument();
      expect(useDiffView.getState().open).toBeNull();
    });
  });
});
