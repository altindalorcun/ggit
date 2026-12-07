import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import { Toolbar } from "../../app/Toolbar";
import { toast, Toaster, TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { ExecResult } from "../../ipc/bindings/ExecResult";
import type { OpProgress } from "../../ipc/bindings/OpProgress";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import { onOpProgress } from "../../ipc/events";
import {
  cancelPlan,
  getRefs,
  planFetchAll,
  planPull,
  planPush,
  planRememberPull,
  runPlan,
} from "../../ipc/repo";
import { ActionDialogHost } from "../actions/ActionDialogHost";
import { useActionDialogs } from "../actions/dialogs";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { useSettings } from "../settings/store";
import { useNetworkOpEvents, useNetworkOps } from "./useNetworkOps";

vi.mock("../../ipc/repo", () => ({
  getRefs: vi.fn(),
  getStatus: vi.fn(() => new Promise(() => {})),
  planFetchAll: vi.fn(),
  planPull: vi.fn(),
  planPush: vi.fn(),
  planRememberPull: vi.fn(),
  planRebaseContinue: vi.fn(),
  planMergeAbort: vi.fn(),
  planRebaseAbort: vi.fn(),
  planStashPop: vi.fn(),
  runPlan: vi.fn(),
  cancelPlan: vi.fn(),
  closeRepository: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));
vi.mock("../../ipc/events", () => ({ onOpProgress: vi.fn() }));
vi.mock("../../design/platform", () => ({ isMac: () => true, isWindows: () => false }));

const MAIN = "a".repeat(40);

function refs(over: Partial<RefsSnapshot> = {}): RefsSnapshot {
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    local: [{ name: "main", target: MAIN, upstream: "origin/main", isHead: true }],
    remotes: [
      { remote: "origin", branches: [{ name: "main", fullName: "origin/main", target: MAIN }] },
    ],
    tags: [],
    stashes: [],
    operation: "none",
    conflictedCount: 0,
    ...over,
  };
}

const plan = (planId: string) => ({ planId, commands: [], risky: null });

/** A `runPlan` that waits until the test settles it. */
function deferredRun() {
  let resolve!: (r: ExecResult) => void;
  let reject!: (e: unknown) => void;
  vi.mocked(runPlan).mockImplementationOnce(
    () =>
      new Promise<ExecResult>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
  );
  return { resolve: (r: ExecResult) => resolve(r), reject: (e: unknown) => reject(e) };
}

let emitProgress: (e: OpProgress) => void = () => {};

function Events() {
  useNetworkOpEvents();
  return null;
}

function renderApp() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <TooltipProvider>
        <Events />
        <Toolbar />
        <ActionDialogHost />
        <GitActionHost />
        <Toaster dismissLabel="Dismiss" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const toolbar = screen.getByTestId("toolbar");
  return (name: string) => within(toolbar).getByRole("button", { name });
}

describe("Fetch, Pull and Push in the toolbar", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    act(() => toast.dismiss());
    useGitActionStore.setState({ pending: null, busy: false });
    useActionDialogs.setState({ current: null });
    useNetworkOps.setState({ ops: {} });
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
    vi.mocked(onOpProgress).mockImplementation(async (cb) => {
      emitProgress = cb;
      return () => {};
    });
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue(refs());
    for (const fn of [planFetchAll, planPull, planPush, planRememberPull, runPlan, cancelPlan]) {
      vi.mocked(fn).mockReset();
    }
    vi.mocked(planFetchAll).mockResolvedValue(plan("fetch"));
    vi.mocked(planPull).mockImplementation(async (_id, mode) => plan(`pull-${mode}`));
    vi.mocked(planPush).mockResolvedValue(plan("push"));
    vi.mocked(planRememberPull).mockResolvedValue(plan("remember"));
    vi.mocked(cancelPlan).mockResolvedValue();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  it("puts Pull, Push and Fetch before Branch, Stash and Pop, with their shortcuts", async () => {
    const button = renderApp();
    await waitFor(() => expect(button("Fetch")).not.toHaveAttribute("aria-disabled"));
    const group = screen.getByRole("group", { name: "Repository actions" });
    // Labelled toolbar Actions (Push's chevron has only an accessible name).
    const names = within(group)
      .getAllByRole("button")
      .map((b) => b.textContent)
      .filter((text) => text !== "");
    expect(names.slice(0, 3)).toEqual(["Pull", "Push", "Fetch"]);
    expect(names.slice(-3)).toEqual(["Branch", "Stash", "Pop"]);

    for (const [name, command, shortcut] of [
      ["Fetch", "git fetch --all", "⌘⇧F"],
      ["Pull", "git pull", "⌘⇧L"],
      ["Push", "git push", "⌘⇧U"],
    ] as const) {
      act(() => button(name).focus());
      const tooltip = await screen.findByRole("tooltip");
      expect(within(tooltip).getByText(command)).toBeInTheDocument();
      expect(tooltip).toHaveTextContent(shortcut);
      act(() => button(name).blur());
      await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    }
  });

  it("shows a fetch's progress on its button, then a success toast", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Fetch")).not.toHaveAttribute("aria-disabled"));
    const run = deferredRun();

    await user.click(button("Fetch"));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "fetch"));
    const fetch = button("Fetch");
    expect(fetch).toHaveAttribute("aria-busy", "true");
    expect(fetch).toHaveAttribute("data-progress", "indeterminate");

    act(() =>
      emitProgress({
        planId: "fetch",
        repoId: "/r/a",
        progress: { phase: "Receiving objects", percent: 45, text: "Receiving objects:  45%" },
      }),
    );
    await waitFor(() => expect(fetch).toHaveAttribute("data-progress", "45"));
    expect(fetch).toHaveAccessibleDescription("Receiving objects · 45%");

    await act(async () => run.resolve({ generation: 3 }));
    expect(await screen.findByText("Fetch complete")).toBeInTheDocument();
    await waitFor(() => expect(button("Fetch")).not.toHaveAttribute("aria-busy"));
  });

  it("cancels a running fetch from its progress popover", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Fetch")).not.toHaveAttribute("aria-disabled"));
    const run = deferredRun();

    await user.click(button("Fetch"));
    await waitFor(() => expect(runPlan).toHaveBeenCalled());
    act(() =>
      emitProgress({
        planId: "fetch",
        repoId: "/r/a",
        progress: { phase: "", percent: null, text: "remote: Counting‮objects" },
      }),
    );
    // From the keyboard, like any menu button.
    act(() => button("Fetch").focus());
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    // A `remote:` line is shown with its hidden characters spelled out.
    expect(menu).toHaveTextContent("remote: Counting\\u202eobjects");
    await user.click(within(menu).getByRole("menuitem", { name: "Cancel Fetch" }));
    expect(cancelPlan).toHaveBeenCalledWith("fetch");

    await act(async () => run.reject({ kind: "cancelled", message: "cancelled" }));
    expect(await screen.findByText("Fetch cancelled")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("lets Cancel be pressed again when cancel_plan fails", async () => {
    const user = userEvent.setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(cancelPlan).mockRejectedValueOnce(new Error("ipc down"));
    const button = renderApp();
    await waitFor(() => expect(button("Fetch")).not.toHaveAttribute("aria-disabled"));
    const run = deferredRun();
    await user.click(button("Fetch"));
    await waitFor(() => expect(runPlan).toHaveBeenCalled());
    act(() => button("Fetch").focus());
    await user.keyboard("{Enter}");
    await user.click(
      within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Cancel Fetch" }),
    );
    await waitFor(() => expect(errors).toHaveBeenCalled());
    await waitFor(() => expect(useNetworkOps.getState().ops.fetch?.cancelling).toBe(false));
    errors.mockRestore();
    await act(async () => run.reject({ kind: "cancelled", message: "cancelled" }));
  });

  it("keeps write controls enabled during a fetch and disables them during a pull", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Fetch")).not.toHaveAttribute("aria-disabled"));

    const fetchRun = deferredRun();
    await user.click(button("Fetch"));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "fetch"));
    expect(button("Branch")).not.toHaveAttribute("aria-disabled");
    expect(button("Stash")).not.toHaveAttribute("aria-disabled");
    // One network operation per repository at a time.
    expect(button("Pull")).toHaveAttribute("aria-disabled", "true");
    await act(async () => fetchRun.resolve({ generation: 3 }));
    await waitFor(() => expect(button("Pull")).not.toHaveAttribute("aria-disabled"));

    const pullRun = deferredRun();
    await user.click(button("Pull"));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "pull-configured"));
    await waitFor(() => expect(button("Branch")).toHaveAttribute("aria-disabled", "true"));
    expect(button("Stash")).toHaveAttribute("aria-disabled", "true");
    await act(async () => pullRun.resolve({ generation: 4 }));
    await waitFor(() => expect(button("Branch")).not.toHaveAttribute("aria-disabled"));
  });

  it("says another network operation is running when the backend refuses with busy", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Fetch")).not.toHaveAttribute("aria-disabled"));
    vi.mocked(runPlan).mockRejectedValueOnce({ kind: "busy", message: "busy" });
    await user.click(button("Fetch"));
    expect(
      await screen.findByText("Another network operation is running for this repository"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("offers Merge or Rebase when the pull diverged, remembering the choice first", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Pull")).not.toHaveAttribute("aria-disabled"));
    vi.mocked(runPlan).mockRejectedValueOnce({ kind: "pullDiverged", message: "hint: diverged" });

    await user.click(button("Pull"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("Your branch and origin/main have diverged");
    for (const name of ["Merge", "Rebase", "Cancel"]) {
      expect(within(dialog).getByRole("button", { name })).toBeInTheDocument();
    }
    await user.click(
      within(dialog).getByRole("checkbox", { name: "Remember my choice for this repository" }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Merge" }));

    await waitFor(() => expect(planPull).toHaveBeenCalledWith("/r/a", "merge"));
    expect(planRememberPull).toHaveBeenCalledWith("/r/a", false);
    const order = vi.mocked(runPlan).mock.calls.map((c) => c[1]);
    expect(order).toEqual(["pull-configured", "remember", "pull-merge"]);
  });

  it("rebases without remembering when the box is left unchecked", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Pull")).not.toHaveAttribute("aria-disabled"));
    vi.mocked(runPlan).mockRejectedValueOnce({ kind: "pullDiverged", message: "" });

    await user.click(button("Pull"));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Rebase" }));
    await waitFor(() => expect(planPull).toHaveBeenCalledWith("/r/a", "rebase"));
    expect(planRememberPull).not.toHaveBeenCalled();
  });

  it("words a pull that stopped in a rebase as a rebase, with the conflicted count", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Pull")).not.toHaveAttribute("aria-disabled"));
    vi.mocked(getRefs).mockResolvedValue(refs({ operation: "rebasing", conflictedCount: 2 }));
    vi.mocked(runPlan).mockRejectedValueOnce({ kind: "mergeConflict", message: "CONFLICT" });

    await user.click(button("Pull"));
    expect(
      await screen.findByText("Rebase stopped with conflicts in 2 files."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Merge stopped/)).not.toBeInTheDocument();
  });

  it("words a pull that stopped in a merge as a merge, with the conflicted count", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Pull")).not.toHaveAttribute("aria-disabled"));
    vi.mocked(getRefs).mockResolvedValue(refs({ operation: "merging", conflictedCount: 1 }));
    vi.mocked(runPlan).mockRejectedValueOnce({ kind: "mergeConflict", message: "CONFLICT" });

    await user.click(button("Pull"));
    expect(await screen.findByText("Merge stopped with conflicts in 1 file.")).toBeInTheDocument();
  });

  it("toasts a rejected push with a Pull action", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Push")).not.toHaveAttribute("aria-disabled"));
    vi.mocked(runPlan).mockRejectedValueOnce({ kind: "pushRejected", message: "! [rejected]" });

    await user.click(button("Push"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The push was rejected");
    await user.click(within(alert).getByRole("button", { name: "Pull" }));
    await waitFor(() => expect(planPull).toHaveBeenCalledWith("/r/a", "configured"));
  });

  it("asks which remote to push to when the branch has no upstream and there are several", async () => {
    vi.mocked(getRefs).mockResolvedValue(
      refs({
        local: [{ name: "main", target: MAIN, upstream: null, isHead: true }],
        remotes: [
          { remote: "backup", branches: [] },
          { remote: "origin", branches: [] },
        ],
      }),
    );
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Push")).not.toHaveAttribute("aria-disabled"));

    await user.click(button("Push"));
    const dialog = await screen.findByRole("dialog");
    expect(planPush).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("radio", { name: "origin" })).toBeChecked();
    expect(dialog).toHaveTextContent("main will track origin/main");
    await user.click(within(dialog).getByRole("radio", { name: "backup" }));
    expect(dialog).toHaveTextContent("main will track backup/main");
    await user.click(within(dialog).getByRole("button", { name: "Push" }));
    await waitFor(() => expect(planPush).toHaveBeenCalledWith("/r/a", "backup", false));
  });

  it("pushes straight to the upstream without asking", async () => {
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Push")).not.toHaveAttribute("aria-disabled"));
    await user.click(button("Push"));
    await waitFor(() => expect(planPush).toHaveBeenCalledWith("/r/a", null, false));
    expect(await screen.findByText("Push complete")).toBeInTheDocument();
  });

  it("force-pushes with lease through the Risky dialog, which counts the commits lost", async () => {
    vi.mocked(planPush).mockResolvedValue({
      planId: "force",
      commands: [
        {
          args: ["push", "--force-with-lease=refs/heads/main:" + MAIN, "--", "origin", "x"],
          stdinPreview: null,
        },
      ],
      risky: { kind: "overwriteRemote", remote: "origin", branch: "main", commits: 3 },
    });
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Push")).not.toHaveAttribute("aria-disabled"));

    await user.click(button("More push options"));
    await user.click(await screen.findByRole("menuitem", { name: "Force Push (with Lease)…" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(planPush).toHaveBeenCalledWith("/r/a", null, true);
    expect(dialog).toHaveTextContent(
      "3 commits on it are not in your branch and will be removed from the remote.",
    );
    expect(runPlan).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Force push" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "force"));
  });

  it("says the remote changed when a force push's lease went stale", async () => {
    vi.mocked(planPush).mockResolvedValue({
      planId: "force",
      commands: [],
      risky: { kind: "overwriteRemote", remote: "origin", branch: "main", commits: 0 },
    });
    vi.mocked(runPlan).mockRejectedValueOnce({ kind: "planExpired", message: "" });
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Push")).not.toHaveAttribute("aria-disabled"));
    await user.click(button("More push options"));
    await user.click(await screen.findByRole("menuitem", { name: "Force Push (with Lease)…" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Force push" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The remote changed since the preview. Fetch and review again.",
    );
  });

  it("closes the Command Preview as the operation starts; progress shows in the toolbar", async () => {
    useSettings.setState({ showCommandPreview: true });
    const user = userEvent.setup();
    const button = renderApp();
    await waitFor(() => expect(button("Fetch")).not.toHaveAttribute("aria-disabled"));
    const run = deferredRun();
    await user.click(button("Fetch"));
    const preview = await screen.findByRole("dialog");
    await user.click(within(preview).getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(button("Fetch")).toHaveAttribute("aria-busy", "true");
    // Focus is back on the button that started it.
    await waitFor(() => expect(button("Fetch")).toHaveFocus());
    await act(async () => run.resolve({ generation: 3 }));
    await waitFor(() => expect(useNetworkOps.getState().ops).toEqual({}));
  });
});
