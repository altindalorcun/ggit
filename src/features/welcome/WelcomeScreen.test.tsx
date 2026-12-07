import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import { summaryFor } from "../../test/summary";
import { useRecentRepos } from "../repo/recent";
import { useTutorial } from "../tutorial/store";
import { useRepoDialogs } from "./repoDialogs";
import { WelcomeScreen } from "./WelcomeScreen";

const launch = vi.hoisted(() => ({ launchTutorial: vi.fn(async () => undefined) }));
vi.mock("../tutorial/launch", () => launch);

const repo = vi.hoisted(() => ({
  openRepository: vi.fn(),
  closeRepository: vi.fn(),
  pickDirectory: vi.fn(),
}));
vi.mock("../../ipc/repo", () => repo);
vi.mock("../../ipc/commands", () => ({
  appInfo: vi.fn(async () => ({
    appVersion: "0.1.0",
    gitStatus: "ready",
    gitVersion: "git version 2.47.0",
    platform: "macos",
  })),
  reprobeGit: vi.fn(),
  getIdentity: vi.fn(async () => ({ name: "Ada", email: "ada@example.com" })),
}));

function renderWelcome() {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <TooltipProvider>
        <WelcomeScreen />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("WelcomeScreen", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    useRecentRepos.setState({ items: [] });
    useRepoDialogs.setState({ current: null });
    useTutorial.setState({
      status: "notStarted",
      practice: null,
      mission: 0,
      explaining: false,
      firstLaunchSeen: false,
    });
  });

  it("Open Repository asks for a folder and opens it", async () => {
    repo.pickDirectory.mockResolvedValue(null);
    renderWelcome();
    await userEvent.click(screen.getByRole("button", { name: /Open Repository/ }));
    expect(repo.pickDirectory).toHaveBeenCalledTimes(1);
  });

  it("Clone and New are enabled and keyboard reachable, and open their dialogs", async () => {
    const user = userEvent.setup();
    renderWelcome();
    const open = screen.getByRole("button", { name: /Open Repository/ });
    open.focus();
    await user.tab();
    const clone = screen.getByRole("button", { name: /Clone Repository/ });
    expect(clone).toHaveFocus();
    expect(clone).not.toHaveAttribute("aria-disabled");
    await user.keyboard("{Enter}");
    expect(useRepoDialogs.getState().current).toEqual({ kind: "clone", fromNewTab: false });
    act(() => useRepoDialogs.getState().close());

    await user.tab();
    const create = screen.getByRole("button", { name: /New Repository/ });
    expect(create).toHaveFocus();
    expect(create).not.toHaveAttribute("aria-disabled");
    await user.keyboard(" ");
    expect(useRepoDialogs.getState().current).toEqual({ kind: "init", fromNewTab: false });
    expect(repo.pickDirectory).not.toHaveBeenCalled();
  });

  it("opens a recent repository on click and on Enter/Space", async () => {
    const user = userEvent.setup();
    repo.openRepository.mockResolvedValue(summaryFor("/r/a"));
    useRecentRepos.getState().add(summaryFor("/r/a"));
    renderWelcome();
    const item = screen.getByRole("button", { name: /^a\b/ });
    await user.click(item);
    item.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(repo.openRepository).toHaveBeenCalledTimes(3);
    expect(repo.openRepository).toHaveBeenCalledWith("/r/a");
  });

  it("removes a recent repository with its × button", async () => {
    useRecentRepos.getState().add(summaryFor("/r/a"));
    useRecentRepos.getState().add(summaryFor("/r/b"));
    renderWelcome();
    await userEvent.click(screen.getByRole("button", { name: "Remove a from recent" }));
    expect(useRecentRepos.getState().items.map((i) => i.path)).toEqual(["/r/b"]);
    expect(screen.queryByRole("button", { name: "Remove a from recent" })).toBeNull();
  });
  describe("Tutorial card", () => {
    const PRACTICE = { id: "p", projectDir: "/p/project", remoteDir: "/p/remote.git" };

    it("on first launch is prominent with Not now; Not now makes it the normal card", async () => {
      const user = userEvent.setup();
      renderWelcome();
      const card = screen.getByRole("region", { name: "New to Git?" });
      expect(card).toHaveAttribute("data-prominent");
      await user.click(screen.getByRole("button", { name: "Not Now" }));
      expect(useTutorial.getState().firstLaunchSeen).toBe(true);
      expect(launch.launchTutorial).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Not Now" })).toBeNull();
      expect(screen.getByRole("region", { name: "New to Git?" })).not.toHaveAttribute(
        "data-prominent",
      );
    });

    it("Start Tutorial launches it and counts as the first-launch choice", async () => {
      const user = userEvent.setup();
      renderWelcome();
      await user.click(screen.getByRole("button", { name: "Start Tutorial" }));
      expect(launch.launchTutorial).toHaveBeenCalledTimes(1);
      expect(useTutorial.getState().firstLaunchSeen).toBe(true);
    });

    it("offers Resume Tutorial while one is active", async () => {
      const user = userEvent.setup();
      useTutorial.setState({ status: "active", practice: PRACTICE, firstLaunchSeen: true });
      renderWelcome();
      expect(screen.queryByRole("button", { name: "Not Now" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "Resume Tutorial" }));
      expect(launch.launchTutorial).toHaveBeenCalledTimes(1);
    });

    it("offers Start Again once finished or ended", () => {
      useTutorial.setState({ status: "ended", firstLaunchSeen: false });
      renderWelcome();
      expect(screen.getByRole("button", { name: "Start Again" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Not Now" })).toBeNull();
    });
    it("New Repository starts in the practice folder while Mission 1 is to do", async () => {
      const user = userEvent.setup();
      useTutorial.setState({
        status: "active",
        practice: PRACTICE,
        mission: 0,
        firstLaunchSeen: true,
      });
      renderWelcome();
      await user.click(screen.getByRole("button", { name: /New Repository/ }));
      expect(useRepoDialogs.getState().current?.initialDir).toBe(PRACTICE.projectDir);
      act(() => useRepoDialogs.getState().close());
      act(() => useTutorial.setState({ mission: 1 }));
      await user.click(screen.getByRole("button", { name: /New Repository/ }));
      expect(useRepoDialogs.getState().current?.initialDir).toBeUndefined();
    });
  });
});
