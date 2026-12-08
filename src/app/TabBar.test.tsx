import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WelcomeScreen } from "../features/welcome/WelcomeScreen";
import { initI18n } from "../i18n";
import { summaryFor } from "../test/summary";
import { useDiffView } from "../features/commit-detail/diffStore";
import { useTutorial } from "../features/tutorial/store";
import { createQueryClient } from "./queryClient";
import { NEW_TAB_ID, tabIdFor, useTabs } from "./store/tabs";
import { TabBar } from "./TabBar";

const repo = vi.hoisted(() => ({
  openRepository: vi.fn(),
  closeRepository: vi.fn(() => Promise.resolve()),
  pickDirectory: vi.fn(),
}));
vi.mock("../ipc/repo", () => repo);
vi.mock("../ipc/commands", () => ({
  appInfo: vi.fn(async () => ({
    appVersion: "0.1.0",
    gitStatus: "ready",
    gitVersion: "git version 2.47.0",
    platform: "macos",
  })),
  reprobeGit: vi.fn(),
  getIdentity: vi.fn(async () => ({ name: "Ada", email: "ada@example.com" })),
}));

function openThree() {
  for (const p of ["/r/a", "/r/b", "/r/c"]) useTabs.getState().openTab(summaryFor(p));
}

describe("TabBar", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    localStorage.clear();
    repo.closeRepository.mockClear();
    useTabs.setState({ tabs: [], activeId: null, restoring: false, newTab: null });
  });

  it("keeps close buttons outside the tablist, which owns only tabs", () => {
    openThree();
    render(<TabBar />);
    const tablist = screen.getByRole("tablist");
    const closes = screen.getAllByRole("button", { name: /^Close / });
    expect(closes).toHaveLength(3);
    for (const close of closes) expect(tablist.contains(close)).toBe(false);
    for (const el of Array.from(tablist.querySelectorAll("[role]"))) {
      expect(el.getAttribute("role")).toBe("tab");
    }
    for (const child of Array.from(tablist.children)) {
      expect(child.getAttribute("role")).toBe("tab");
    }
  });

  it("leaving a tab whose Conflict View holds unsaved text asks its guard first", async () => {
    const user = userEvent.setup();
    openThree();
    const held: (() => void)[] = [];
    useDiffView.setState({
      open: { tabId: tabIdFor("/r/c"), commitId: "WIP", path: "f", conflict: true },
      guard: (proceed) => {
        held.push(proceed);
        return false;
      },
    });
    render(<TabBar />);
    await user.click(screen.getByRole("tab", { name: "a" }));
    expect(useTabs.getState().activeId).toBe(tabIdFor("/r/c"));
    await user.click(screen.getByRole("button", { name: "Close c" }));
    expect(useTabs.getState().tabs).toHaveLength(3);
    act(() => held[0]());
    expect(useTabs.getState().activeId).toBe(tabIdFor("/r/a"));
    useDiffView.setState({ open: null, guard: null });
  });

  it("moves between tabs with the arrow keys", async () => {
    const user = userEvent.setup();
    openThree();
    render(<TabBar />);
    screen.getByRole("tab", { name: "c" }).focus();
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("tab", { name: "b" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "b" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getByRole("tab", { name: "a" })).toHaveFocus();
  });

  it("closing via keyboard focuses the newly active tab and releases the repo", async () => {
    const user = userEvent.setup();
    openThree();
    useTabs.getState().activate("tab:/r/b");
    render(<TabBar />);
    screen.getByRole("button", { name: "Close b" }).focus();
    await user.keyboard("{Enter}");
    expect(repo.closeRepository).toHaveBeenCalledWith("/r/b");
    expect(screen.getByRole("tab", { name: "c" })).toHaveFocus();
  });

  it("does not move focus after a mouse close, nor later", async () => {
    const user = userEvent.setup();
    openThree();
    render(<TabBar />);
    await user.click(screen.getByRole("button", { name: "Close a" }));
    screen.getByRole("tab", { name: "c" }).focus();
    act(() => useTabs.getState().activate("tab:/r/b"));
    expect(screen.getByRole("tab", { name: "c" })).toHaveFocus();
  });

  it("closing the last tab via keyboard focuses the Welcome Screen's first action", async () => {
    const user = userEvent.setup();
    useTabs.getState().openTab(summaryFor("/r/a"));
    function Harness() {
      const hasTabs = useTabs((s) => s.tabs.length > 0);
      return (
        <QueryClientProvider client={createQueryClient()}>
          <TabBar />
          {hasTabs ? null : <WelcomeScreen />}
        </QueryClientProvider>
      );
    }
    render(<Harness />);
    screen.getByRole("button", { name: "Close a" }).focus();
    await user.keyboard(" ");
    expect(screen.getByRole("button", { name: /Open Repository/ })).toHaveFocus();
  });

  describe("New Tab", () => {
    it("+ opens one New Tab after the open tabs, selected, with its own close button", async () => {
      const user = userEvent.setup();
      openThree();
      render(<TabBar />);
      const plus = screen.getByRole("button", { name: "New Tab" });
      await user.click(plus);
      await user.click(plus);
      expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
        "a",
        "b",
        "c",
        "New Tab",
      ]);
      expect(screen.getByRole("tab", { name: "New Tab" })).toHaveAttribute("aria-selected", "true");
      expect(useTabs.getState().activeId).toBe(NEW_TAB_ID);
      expect(screen.getByRole("button", { name: "Close New Tab" })).toBeInTheDocument();
    });

    it("is reached with the arrow keys like any tab", async () => {
      const user = userEvent.setup();
      openThree();
      act(() => useTabs.getState().openNewTab());
      render(<TabBar />);
      screen.getByRole("tab", { name: "New Tab" }).focus();
      await user.keyboard("{ArrowLeft}");
      expect(screen.getByRole("tab", { name: "c" })).toHaveFocus();
      await user.keyboard("{End}");
      expect(screen.getByRole("tab", { name: "New Tab" })).toHaveFocus();
      expect(useTabs.getState().activeId).toBe(NEW_TAB_ID);
    });

    it("closing it via keyboard returns to the tab that was active, releasing nothing", async () => {
      const user = userEvent.setup();
      openThree();
      useTabs.getState().activate("tab:/r/a");
      act(() => useTabs.getState().openNewTab());
      render(<TabBar />);
      screen.getByRole("button", { name: "Close New Tab" }).focus();
      await user.keyboard("{Enter}");
      expect(screen.queryByRole("tab", { name: "New Tab" })).not.toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "a" })).toHaveFocus();
      expect(repo.closeRepository).not.toHaveBeenCalled();
    });

    it("is named in Turkish", async () => {
      await initI18n("tr-TR");
      try {
        openThree();
        act(() => useTabs.getState().openNewTab());
        render(<TabBar />);
        expect(screen.getByRole("tab", { name: "Yeni Sekme" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Yeni Sekme" })).toBeInTheDocument();
      } finally {
        await initI18n("en-US");
      }
    });
  });
  it("marks the Practice Repository's tab with a Practice badge", () => {
    openThree();
    useTutorial.setState({
      status: "active",
      practice: { id: "p", projectDir: "/r/b", remoteDir: "/r/remote.git" },
    });
    render(<TabBar />);
    const practice = screen.getByRole("tab", { name: /^b/ });
    expect(practice).toHaveTextContent("Practice");
    expect(screen.getAllByText("Practice")).toHaveLength(1);
    act(() => useTutorial.setState({ status: "ended", practice: null }));
    expect(screen.queryByText("Practice")).toBeNull();
  });

  describe("overflow", () => {
    const scrollIntoView = vi.fn();
    beforeEach(() => {
      scrollIntoView.mockClear();
      Element.prototype.scrollIntoView = scrollIntoView;
      vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(1000);
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });
    function openMany(n: number) {
      for (let i = 0; i < n; i++) useTabs.getState().openTab(summaryFor(`/r/t${i}`));
    }

    it("scrolls the activated tab into view", () => {
      openMany(20);
      render(<TabBar />);
      act(() => useTabs.getState().activate(tabIdFor("/r/t19")));
      const last = scrollIntoView.mock.contexts[scrollIntoView.mock.contexts.length - 1];
      expect(last).toBe(screen.getByRole("tab", { name: "t19" }));
      expect(scrollIntoView).toHaveBeenLastCalledWith(
        expect.objectContaining({ inline: "nearest", block: "nearest" }),
      );
    });

    it("maps a vertical wheel delta to horizontal scroll", () => {
      openMany(20);
      const { container } = render(<TabBar />);
      const scroller = screen.getByRole("tablist").parentElement as HTMLElement;
      expect(container).toContainElement(scroller);
      fireEvent.wheel(scroller, { deltaY: 120 });
      expect(scroller.scrollLeft).toBe(120);
    });

    it("fades only the side with hidden tabs", () => {
      openMany(20);
      render(<TabBar />);
      const scroller = screen.getByRole("tablist").parentElement as HTMLElement;
      expect(scroller).toHaveAttribute("data-fade-end");
      expect(scroller).not.toHaveAttribute("data-fade-start");
      scroller.scrollLeft = 600;
      fireEvent.scroll(scroller);
      expect(scroller).toHaveAttribute("data-fade-start");
      expect(scroller).not.toHaveAttribute("data-fade-end");
    });
  });
});
