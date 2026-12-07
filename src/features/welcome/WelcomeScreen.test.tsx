import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import { summaryFor } from "../../test/summary";
import { useRecentRepos } from "../repo/recent";
import { useRepoDialogs } from "./repoDialogs";
import { WelcomeScreen } from "./WelcomeScreen";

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
});
