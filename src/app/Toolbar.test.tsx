import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isMac } from "../design/platform";
import { initI18n } from "../i18n";
import type { RefsSnapshot } from "../ipc/bindings/RefsSnapshot";
import { appInfo } from "../ipc/commands";
import { getRefs, planStashPop, runPlan } from "../ipc/repo";
import { useActionDialogs } from "../features/actions/dialogs";
import { useCommandLog } from "../features/command-log/store";
import { useGitActionStore } from "../features/actions/useGitAction";
import { resetGitReadiness } from "../features/git/useGitReady";
import { useSettings } from "../features/settings/store";
import { createQueryClient } from "./queryClient";
import { useTabs } from "./store/tabs";
import { useNativeMenu } from "./nativeMenuState";
import { Toolbar } from "./Toolbar";

vi.mock("../ipc/repo", () => ({
  getRefs: vi.fn(),
  planStashPop: vi.fn(),
  runPlan: vi.fn(),
  closeRepository: vi.fn(),
}));
vi.mock("../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));
const perform = vi.hoisted(() => vi.fn());
vi.mock("../features/actions/useRepoActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../features/actions/useRepoActions")>();
  return {
    ...actual,
    // The Command Log button runs the registry Action: spy on its perform
    useCommandLogAction: () => ({ ...actual.useCommandLogAction(), perform }),
  };
});
vi.mock("../design/platform", () => ({ isMac: vi.fn(() => true), isWindows: () => false }));

const STASH0 = "5".repeat(40);

function refs(over: Partial<RefsSnapshot> = {}): RefsSnapshot {
  return {
    head: { kind: "branch", name: "main", target: "a".repeat(40) },
    local: [],
    remotes: [],
    tags: [],
    stashes: [{ index: 0, message: "On main: wip", target: STASH0 }],
    operation: "none",
    conflictedCount: 0,
    ...over,
  };
}

function renderToolbar() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <Toolbar />
    </QueryClientProvider>,
  );
  const toolbar = screen.getByTestId("toolbar");
  return (name: string) => within(toolbar).getByRole("button", { name });
}

describe("Toolbar Actions", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    vi.mocked(isMac).mockReturnValue(true);
    useNativeMenu.setState({ installed: false });
    resetGitReadiness();
    useGitActionStore.setState({ pending: null, busy: false });
    useActionDialogs.setState({ current: null });
    useSettings.setState({ showCommandPreview: false });
    useTabs.setState({
      tabs: [{ id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" }],
      activeId: "tab:/r/a",
    });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue(refs());
    vi.mocked(planStashPop).mockReset();
    vi.mocked(planStashPop).mockResolvedValue({ planId: "pop", commands: [], risky: null });
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  it("renders the Command Log button from the registry Action", async () => {
    const user = userEvent.setup();
    perform.mockClear();
    useCommandLog.setState({ open: false });
    const button = renderToolbar();
    const log = button("Command Log");
    expect(log).toHaveAttribute("aria-pressed", "false");
    expect(log.textContent).toBe("");

    act(() => log.focus());
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Every Git command ggit ran, with its output.");
    expect(tooltip).toHaveTextContent("⌘J");
    act(() => log.blur());

    await user.click(log);
    expect(perform).toHaveBeenCalledTimes(1);
    act(() => useCommandLog.setState({ open: true }));
    expect(button("Command Log")).toHaveAttribute("aria-pressed", "true");
  });

  describe("Help menu", () => {
    const help = () => screen.queryByRole("button", { name: "Help" });

    it("is present off macOS", () => {
      vi.mocked(isMac).mockReturnValue(false);
      renderToolbar();
      expect(help()).toBeInTheDocument();
    });

    it("is absent on macOS once the native menu is installed", () => {
      vi.mocked(isMac).mockReturnValue(true);
      useNativeMenu.setState({ installed: true });
      renderToolbar();
      expect(help()).not.toBeInTheDocument();
    });

    it("stays on macOS when the native menu failed to install", () => {
      vi.mocked(isMac).mockReturnValue(true);
      useNativeMenu.setState({ installed: false });
      renderToolbar();
      expect(help()).toBeInTheDocument();
    });
  });

  it("shows Branch, Stash and Pop, each with its explanation, git command and shortcut", async () => {
    const user = userEvent.setup();
    const button = renderToolbar();
    await waitFor(() => expect(button("Pop")).not.toHaveAttribute("aria-disabled"));

    const expected: [string, string, string][] = [
      ["Branch", "git switch -c <name> <start>", "⌘⇧N"],
      ["Stash", "git stash push -u -m <message>", "⌘⇧S"],
      ["Pop", "git stash pop stash@{<n>}", "⌘⇧P"],
    ];
    for (const [name, command, shortcut] of expected) {
      act(() => button(name).focus());
      const tooltip = await screen.findByRole("tooltip");
      expect(within(tooltip).getByText(command)).toBeInTheDocument();
      expect(tooltip).toHaveTextContent(shortcut);
      act(() => button(name).blur());
      await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    }

    await user.click(button("Branch"));
    expect(useActionDialogs.getState().current?.dialog.kind).toBe("createBranch");
    await user.click(button("Pop"));
    await waitFor(() => expect(planStashPop).toHaveBeenCalledWith("/r/a", 0, STASH0));
  });

  it("disables Pop when there are no stashes and its tooltip says why", async () => {
    vi.mocked(getRefs).mockResolvedValue(refs({ stashes: [] }));
    const user = userEvent.setup();
    const button = renderToolbar();
    await waitFor(() => expect(button("Stash")).not.toHaveAttribute("aria-disabled"));
    const pop = button("Pop");
    expect(pop).toHaveAttribute("aria-disabled", "true");

    act(() => pop.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent("There are no stashes.");
    await user.click(pop);
    expect(planStashPop).not.toHaveBeenCalled();
  });

  it("shows no repository Actions without an open tab", () => {
    useTabs.setState({ tabs: [], activeId: null });
    renderToolbar();
    expect(screen.queryByRole("button", { name: "Branch" })).not.toBeInTheDocument();
  });
});
