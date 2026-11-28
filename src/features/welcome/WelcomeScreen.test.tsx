import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import { summaryFor } from "../../test/summary";
import { useRecentRepos } from "../repo/recent";
import { WelcomeScreen } from "./WelcomeScreen";

const repo = vi.hoisted(() => ({
  openRepository: vi.fn(),
  closeRepository: vi.fn(),
  pickDirectory: vi.fn(),
}));
vi.mock("../../ipc/repo", () => repo);

function renderWelcome() {
  return render(
    <TooltipProvider>
      <WelcomeScreen />
    </TooltipProvider>,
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
  });

  it("Open Repository asks for a folder and opens it", async () => {
    repo.pickDirectory.mockResolvedValue(null);
    renderWelcome();
    await userEvent.click(screen.getByRole("button", { name: /Open Repository/ }));
    expect(repo.pickDirectory).toHaveBeenCalledTimes(1);
  });

  it("Clone and New are aria-disabled and inert", async () => {
    renderWelcome();
    for (const name of [/Clone Repository/, /New Repository/]) {
      const b = screen.getByRole("button", { name });
      expect(b).toHaveAttribute("aria-disabled", "true");
      await userEvent.click(b);
    }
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
