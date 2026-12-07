import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTabs } from "../../app/store/tabs";
import { toast, Toaster, TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import { appInfo } from "../../ipc/commands";
import { openRepository, pickDirectory, planInit, runDetachedPlan } from "../../ipc/repo";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { useRecentRepos } from "../repo/recent";
import { useSettings } from "../settings/store";
import { summaryFor } from "../../test/summary";
import { InitDialog } from "./InitDialog";

vi.mock("../../ipc/repo", () => ({
  closeRepository: vi.fn(),
  openRepository: vi.fn(),
  pickDirectory: vi.fn(),
  planInit: vi.fn(),
  runDetachedPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const onClose = vi.fn();

function renderDialog(initialDir?: string) {
  render(
    <TooltipProvider>
      <InitDialog open fromNewTab={false} initialDir={initialDir} onClose={onClose} />
      <GitActionHost />
      <Toaster dismissLabel="Dismiss" />
    </TooltipProvider>,
  );
  const dialog = screen.getByRole("dialog", { name: "New Repository" });
  return {
    dialog,
    create: within(dialog).getByRole("button", { name: "Create Repository Here" }),
  };
}

async function pick(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
  vi.mocked(pickDirectory).mockResolvedValueOnce("/work/new project");
  await user.click(within(dialog).getByRole("button", { name: /Choose/ }));
  await within(dialog).findByText("/work/new project");
}

describe("InitDialog", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    vi.resetAllMocks();
    resetGitReadiness();
    act(() => toast.dismiss());
    localStorage.clear();
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: false });
    useTabs.setState({ tabs: [], activeId: null, restoring: false, newTab: null });
    useRecentRepos.setState({ items: [] });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(openRepository).mockImplementation(async (path) => summaryFor(path));
  });

  it("creates the repository in the chosen folder through the Command Preview and opens it", async () => {
    useSettings.setState({ showCommandPreview: true });
    vi.mocked(planInit).mockResolvedValue({
      planId: "i1",
      commands: [{ args: ["init", "--", "/work/new project"], stdinPreview: null }],
      risky: null,
    });
    vi.mocked(runDetachedPlan).mockResolvedValue({ repoPath: "/work/new project" });
    const user = userEvent.setup();
    const { dialog, create } = renderDialog();
    expect(create).toBeDisabled();
    await pick(user, dialog);
    await user.click(create);
    await waitFor(() => expect(planInit).toHaveBeenCalledWith("/work/new project"));
    const preview = await screen.findByRole("dialog", { name: "Run this Git command?" });
    await user.click(within(preview).getByRole("button", { name: "Run" }));
    await waitFor(() => expect(runDetachedPlan).toHaveBeenCalledWith("i1"));
    await waitFor(() => expect(openRepository).toHaveBeenCalledWith("/work/new project"));
    expect(useTabs.getState().tabs.map((t) => t.path)).toEqual(["/work/new project"]);
    expect(onClose).toHaveBeenCalled();
  });

  it("offers to open a folder that already is a repository", async () => {
    vi.mocked(planInit).mockRejectedValue({ kind: "alreadyRepository", message: "" });
    const user = userEvent.setup();
    const { dialog, create } = renderDialog();
    await pick(user, dialog);
    await user.click(create);
    expect(
      await within(dialog).findByText("This folder is already a Git repository."),
    ).toBeVisible();
    expect(runDetachedPlan).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Open It Instead" }));
    await waitFor(() => expect(openRepository).toHaveBeenCalledWith("/work/new project"));
    expect(useTabs.getState().tabs.map((t) => t.path)).toEqual(["/work/new project"]);
    expect(onClose).toHaveBeenCalled();
  });
  it("starts in a prefilled folder, which can still be changed", async () => {
    vi.mocked(planInit).mockResolvedValue({ planId: "i2", commands: [], risky: null });
    vi.mocked(runDetachedPlan).mockResolvedValue({ repoPath: "/work/new project" });
    const user = userEvent.setup();
    const { dialog, create } = renderDialog("/practice/project");
    expect(within(dialog).getByText("/practice/project")).toBeInTheDocument();
    expect(create).toBeEnabled();
    await pick(user, dialog);
    expect(within(dialog).queryByText("/practice/project")).toBeNull();
    await user.click(create);
    await waitFor(() => expect(planInit).toHaveBeenCalledWith("/work/new project"));
  });
});
