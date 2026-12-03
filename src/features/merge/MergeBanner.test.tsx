import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { toast, Toaster, TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import type { WorkingStatus } from "../../ipc/bindings/WorkingStatus";
import type { RepoOperation } from "../../ipc/bindings/RepoOperation";
import { appInfo } from "../../ipc/commands";
import { getRefs, getStatus, planMergeAbort, planRebaseAbort, runPlan } from "../../ipc/repo";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { graphGridId } from "../graph/GraphView";
import { resetRepoGenerations } from "../repo/generation";
import { invalidateRepo } from "../repo/invalidateRepo";
import { useSettings } from "../settings/store";
import { MergeBanner } from "./MergeBanner";

vi.mock("../../ipc/repo", () => ({
  getRefs: vi.fn(),
  getStatus: vi.fn(),
  planMergeAbort: vi.fn(),
  planRebaseAbort: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);

function refs(operation: RepoOperation, conflictedCount = 0): RefsSnapshot {
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    local: [{ name: "main", target: MAIN, upstream: null, isHead: true }],
    remotes: [],
    tags: [],
    stashes: [],
    operation,
    conflictedCount,
  };
}

let current: RefsSnapshot;

function conflictedStatus(paths: string[]): WorkingStatus {
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    upstream: null,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: paths.map((path) => ({ path, oldPath: null, kind: "conflicted" })),
    needsIndexRefresh: false,
    isClean: paths.length === 0,
  };
}

function renderBanner() {
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <div role="grid" aria-label="Commit graph" id={graphGridId(TAB.id)} tabIndex={0} />
        <MergeBanner tab={TAB} />
        <GitActionHost />
        <Toaster dismissLabel="Dismiss" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return client;
}

describe("MergeBanner", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    act(() => toast.dismiss());
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: true });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    current = refs("merging", 2);
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockImplementation(async () => current);
    // Until a test says otherwise the status is unreadable: the count comes from the refs.
    vi.mocked(getStatus).mockReset();
    vi.mocked(getStatus).mockRejectedValue({ kind: "io", message: "unreadable" });
    vi.mocked(planMergeAbort).mockReset();
    vi.mocked(planMergeAbort).mockResolvedValue({
      planId: "abort",
      commands: [{ args: ["merge", "--abort"], stdinPreview: null }],
      risky: { kind: "abortMerge", changed: 2, conflicted: 2 },
    });
    vi.mocked(runPlan).mockReset();
  });

  it("says a merge is in progress with the conflicted count, and where to resolve it", async () => {
    renderBanner();
    const live = screen.getByRole("status");
    await waitFor(() => expect(live).toHaveTextContent("Merge in progress · 2 conflicted files"));
    // Only the title line is announced; the hint and Abort Merge are outside the live region.
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(live.textContent).toBe("Merge in progress · 2 conflicted files");
    expect(within(live).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByText(/later version/)).toHaveTextContent("git status");
    expect(screen.getByText(/later version/).closest('[role="status"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Abort Merge" })).toBeInTheDocument();
  });

  it("aborts through the Risky Action dialog, then hides when the merge is over", async () => {
    const user = userEvent.setup();
    const client = renderBanner();
    const abort = await screen.findByRole("button", { name: "Abort Merge" });
    await waitFor(() => expect(abort).not.toHaveAttribute("aria-disabled"));
    vi.mocked(runPlan).mockImplementation(async () => {
      current = refs("none");
      return { generation: 2 };
    });

    await user.click(abort);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveAccessibleName("Abort merge?");
    expect(dialog).toHaveTextContent(
      "Your changes in 2 files (2 still conflicted) will be reset to the state before the merge.",
    );
    expect(dialog).toHaveTextContent("git merge --abort");
    expect(planMergeAbort).toHaveBeenCalledWith("/r/a");
    expect(runPlan).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Abort merge" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "abort"));
    // `repo-changed` follows the write.
    act(() => invalidateRepo("/r/a", { refs: true, worktree: true, config: false }, client));
    await waitFor(() => expect(screen.getByRole("status")).toBeEmptyDOMElement());
  });

  it("gives focus to the graph once the abort ran and the banner went away", async () => {
    resetRepoGenerations();
    const user = userEvent.setup();
    const client = renderBanner();
    const abort = await screen.findByRole("button", { name: "Abort Merge" });
    await waitFor(() => expect(abort).not.toHaveAttribute("aria-disabled"));
    vi.mocked(runPlan).mockImplementation(async () => {
      current = refs("none");
      return { generation: 2 };
    });

    abort.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Abort merge" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "abort"));
    act(() =>
      invalidateRepo("/r/a", { refs: true, worktree: true, config: false, generation: 2 }, client),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("grid", { name: "Commit graph" })).toHaveFocus());
  });

  it("returns focus to the Abort button when the abort dialog is cancelled", async () => {
    const user = userEvent.setup();
    renderBanner();
    const abort = await screen.findByRole("button", { name: "Abort Merge" });
    await waitFor(() => expect(abort).not.toHaveAttribute("aria-disabled"));

    abort.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await waitFor(() => expect(abort).toHaveFocus());
    expect(runPlan).not.toHaveBeenCalled();
  });

  it("counts conflicts from the working-copy status, which follows files resolved elsewhere", async () => {
    vi.mocked(getStatus).mockResolvedValue(conflictedStatus(["a.txt"]));
    const client = renderBanner();
    const live = screen.getByRole("status");
    await waitFor(() => expect(live).toHaveTextContent("Merge in progress · 1 conflicted file"));

    vi.mocked(getStatus).mockResolvedValue(conflictedStatus([]));
    act(() => invalidateRepo("/r/a", { worktree: true }, client));
    await waitFor(() =>
      expect(live).toHaveTextContent("Merge in progress · no conflicted files left"),
    );
    expect(screen.getByText("Commit to finish the merge, or abort it.")).toBeInTheDocument();
  });

  it("offers Abort Rebase while a rebase is in progress, through the Risky dialog", async () => {
    current = refs("rebasing");
    vi.mocked(planRebaseAbort).mockResolvedValue({
      planId: "rebase-abort",
      commands: [{ args: ["rebase", "--abort"], stdinPreview: null }],
      risky: { kind: "abortRebase", changed: 1, conflicted: 1 },
    });
    resetRepoGenerations();
    const user = userEvent.setup();
    const client = renderBanner();
    const live = screen.getByRole("status");
    await waitFor(() => expect(live.textContent).toBe("Rebase in progress"));
    const abort = await screen.findByRole("button", { name: "Abort Rebase" });
    await waitFor(() => expect(abort).not.toHaveAttribute("aria-disabled"));

    await user.click(abort);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveAccessibleName("Abort rebase?");
    expect(dialog).toHaveTextContent("git rebase --abort");
    expect(planRebaseAbort).toHaveBeenCalledWith("/r/a");
    vi.mocked(runPlan).mockImplementation(async () => {
      current = refs("none");
      return { generation: 2 };
    });
    await user.click(within(dialog).getByRole("button", { name: "Abort rebase" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "rebase-abort"));
    act(() =>
      invalidateRepo("/r/a", { refs: true, worktree: true, config: false, generation: 2 }, client),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("grid", { name: "Commit graph" })).toHaveFocus());
  });

  it("names any other operation in a neutral banner with no actions", async () => {
    const cases: [RepoOperation, string][] = [
      ["cherryPicking", "Cherry-pick in progress"],
      ["reverting", "Revert in progress"],
      ["bisecting", "Bisect in progress"],
      ["applyingMailbox", "Applying patches (git am) in progress"],
    ];
    for (const [operation, text] of cases) {
      current = refs(operation);
      const { unmount } = render(
        <QueryClientProvider client={createQueryClient()}>
          <MergeBanner tab={TAB} />
        </QueryClientProvider>,
      );
      const live = screen.getByRole("status");
      await waitFor(() => expect(live.textContent).toBe(text));
      expect(screen.queryByRole("button"), operation).not.toBeInTheDocument();
      unmount();
    }
  });

  it("shows nothing while no operation is in progress", async () => {
    current = refs("none");
    renderBanner();
    await waitFor(() => expect(getRefs).toHaveBeenCalled());
    await act(async () => {});
    // The live region is there (so an arriving banner is announced), but empty.
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });
});
