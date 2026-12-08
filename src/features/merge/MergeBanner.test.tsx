import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import userEvent from "@testing-library/user-event";
import { MotionGlobalConfig } from "motion/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { toast, Toaster, TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import type { WorkingStatus } from "../../ipc/bindings/WorkingStatus";
import type { RepoOperation } from "../../ipc/bindings/RepoOperation";
import { appInfo } from "../../ipc/commands";
import {
  getOperationState,
  getRefs,
  getStatus,
  planMergeAbort,
  planRebaseAbort,
  planRebaseContinue,
  runPlan,
} from "../../ipc/repo";
import { GitActionHost } from "../actions/GitActionHost";
import { CommitComposer } from "../changes/CommitComposer";
import { useCommitDraft } from "../changes/commitDraft";
import { useComposerFocus } from "../changes/composerFocus";
import { WIP, useSelectedCommit, useSelection } from "../graph/selection";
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
  planRebaseContinue: vi.fn(),
  getOperationState: vi.fn(),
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

function conflictedStatus(paths: string[], unstaged: string[] = []): WorkingStatus {
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    upstream: null,
    staged: [],
    unstaged: unstaged.map((path) => ({ path, oldPath: null, kind: "modified" })),
    untracked: [],
    conflicted: paths.map((path) => ({ path, oldPath: null, kind: "conflicted" })),
    needsIndexRefresh: false,
    isClean: paths.length === 0 && unstaged.length === 0,
  };
}

/** The Changes panel's composer, shown while the WIP row is selected (as in the app). */
function WipComposer() {
  const wip = useSelectedCommit(TAB.id) === WIP;
  return wip ? <CommitComposer repoId="/r/a" tabId={TAB.id} stagedCount={1} /> : null;
}

function renderBanner() {
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <div role="grid" aria-label="Commit graph" id={graphGridId(TAB.id)} tabIndex={0} />
        <MergeBanner tab={TAB} />
        <WipComposer />
        <GitActionHost />
        <Toaster dismissLabel="Dismiss" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return client;
}

/** Captures every ResizeObserver callback, and gives elements the height `box.height`. */
const box = { height: 0 };
const observed: (() => void)[] = [];
class CapturingObserver implements ResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    observed.push(() => callback([], this));
  }
  observe() {}
  unobserve() {}
  disconnect() {}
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
    vi.mocked(planRebaseContinue).mockReset();
    vi.mocked(getOperationState).mockReset();
    vi.mocked(getOperationState).mockResolvedValue({
      operation: "merging",
      ours: null,
      theirs: null,
      mergeMessage: null,
    });
    useSelection.setState({ selectedByTab: {} });
    useComposerFocus.setState({ request: null });
    useCommitDraft.setState({ drafts: {}, mergePrefilled: {}, mergePrefill: {} });
  });

  describe("height reports", () => {
    const original = globalThis.ResizeObserver;
    const rect = Element.prototype.getBoundingClientRect;
    beforeEach(() => {
      observed.length = 0;
      box.height = 0;
      globalThis.ResizeObserver = CapturingObserver;
      Element.prototype.getBoundingClientRect = function () {
        return {
          ...rect.call(this),
          height: this.hasAttribute("data-tutorial-target") ? box.height : 0,
        };
      };
    });
    afterEach(() => {
      globalThis.ResizeObserver = original;
      Element.prototype.getBoundingClientRect = rect;
      vi.unstubAllGlobals();
    });

    function renderWithHost(onHeightChange: (h: number) => void) {
      const insetHost = createRef<HTMLDivElement>();
      const client = createQueryClient();
      render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <div ref={insetHost} />
            <MergeBanner tab={TAB} onHeightChange={onHeightChange} insetHost={insetHost} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
      return { host: insetHost, client };
    }

    const live = (host: { current: HTMLElement | null }) =>
      host.current?.style.getPropertyValue("--banner-live-inset");

    it("hears only the settled height, while the in-flight one goes to the host", async () => {
      const onHeightChange = vi.fn();
      const { host } = renderWithHost(onHeightChange);
      await screen.findByRole("button", { name: "Abort Merge" });
      // Ten frames of the unfold: the host follows, the callback stays quiet.
      for (let h = 4; h <= 40; h += 4) {
        box.height = h;
        act(() => observed.forEach((fire) => fire()));
        expect(host.current?.style.getPropertyValue("--banner-live-inset")).toBe(`${h}px`);
      }
      expect(onHeightChange).not.toHaveBeenCalled();
      // The animation completes: one settled height.
      await waitFor(() => expect(onHeightChange).toHaveBeenCalledTimes(1));
      expect(onHeightChange).toHaveBeenCalledWith(40);
    });

    it("settles again when the height changes with no animation running", async () => {
      // Animations complete instantly, so none can still be running when the height changes.
      MotionGlobalConfig.skipAnimations = true;
      onTestFinished(() => {
        MotionGlobalConfig.skipAnimations = false;
      });
      box.height = 40;
      const onHeightChange = vi.fn();
      const { host } = renderWithHost(onHeightChange);
      await screen.findByRole("button", { name: "Abort Merge" });
      act(() => observed.forEach((fire) => fire()));
      await waitFor(() => expect(onHeightChange).toHaveBeenCalledWith(40));
      onHeightChange.mockClear();
      // The hint wraps onto a second line: no animation, a new settled height.
      box.height = 58;
      act(() => observed.forEach((fire) => fire()));
      expect(onHeightChange).toHaveBeenCalledTimes(1);
      expect(onHeightChange).toHaveBeenCalledWith(58);
      expect(live(host)).toBe("58px");
    });

    it("ends at 0 when the banner folds away", async () => {
      box.height = 40;
      const onHeightChange = vi.fn();
      const { host, client } = renderWithHost(onHeightChange);
      await screen.findByRole("button", { name: "Abort Merge" });
      current = refs("none");
      act(() => invalidateRepo("/r/a", { refs: true, worktree: false, config: false }, client));
      await waitFor(() => expect(live(host)).toBe("0px"));
      await waitFor(() => expect(onHeightChange.mock.lastCall ?? [0]).toEqual([0]));
    });

    it("reports once with reduced motion", async () => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query.includes("reduce"),
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        onchange: null,
        dispatchEvent: () => false,
      }));
      box.height = 40;
      const onHeightChange = vi.fn();
      renderWithHost(onHeightChange);
      await screen.findByRole("button", { name: "Abort Merge" });
      act(() => observed.forEach((fire) => fire()));
      await waitFor(() => expect(onHeightChange).toHaveBeenCalledWith(40));
      expect(onHeightChange).toHaveBeenCalledTimes(1);
    });
  });

  it("says a merge is in progress with the conflicted count, and where to resolve it", async () => {
    renderBanner();
    const live = screen.getByRole("status");
    await waitFor(() => expect(live).toHaveTextContent("Merge in progress · 2 conflicted files"));
    // Only the title line is announced; the hint and Abort Merge are outside the live region.
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(live.textContent).toBe("Merge in progress · 2 conflicted files");
    expect(within(live).queryByRole("button")).not.toBeInTheDocument();
    const hint = screen.getByText("Resolve the conflicted files, then commit the merge");
    expect(hint.closest('[role="status"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Abort Merge" })).toBeInTheDocument();
    // Committing waits for the conflicts.
    expect(screen.queryByRole("button", { name: "Commit Merge" })).not.toBeInTheDocument();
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

  it("offers Commit Merge once no file is conflicted: it selects the WIP row and focuses the composer", async () => {
    vi.mocked(getStatus).mockResolvedValue(conflictedStatus(["a.txt"]));
    const user = userEvent.setup();
    const client = renderBanner();
    await screen.findByRole("button", { name: "Abort Merge" });
    expect(screen.queryByRole("button", { name: "Commit Merge" })).not.toBeInTheDocument();

    vi.mocked(getStatus).mockResolvedValue(conflictedStatus([]));
    act(() => invalidateRepo("/r/a", { worktree: true }, client));
    const commit = await screen.findByRole("button", { name: "Commit Merge" });
    await waitFor(() => expect(commit).not.toHaveAttribute("aria-disabled"));
    await user.click(commit);
    expect(useSelection.getState().selectedByTab[TAB.id]).toBe(WIP);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Summary" })).toHaveFocus());
    // It only leads to the composer: nothing is committed yet.
    expect(runPlan).not.toHaveBeenCalled();
  });

  it("Continue Rebase waits for the conflicts, saying why, then continues the rebase", async () => {
    current = refs("rebasing", 1);
    vi.mocked(getStatus).mockResolvedValue(conflictedStatus(["a.txt"]));
    vi.mocked(planRebaseContinue).mockResolvedValue({
      planId: "continue",
      commands: [{ args: ["rebase", "--continue"], stdinPreview: null }],
      risky: null,
    });
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
    resetRepoGenerations();
    const user = userEvent.setup();
    const client = renderBanner();
    expect(
      await screen.findByText("Resolve the conflicted files, then continue the rebase"),
    ).toBeInTheDocument();
    const next = await screen.findByRole("button", { name: "Continue Rebase" });
    await waitFor(() => expect(next).toHaveAttribute("aria-disabled", "true"));
    act(() => next.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Resolve all conflicts first.");
    expect(screen.getByRole("tooltip")).toHaveTextContent("git rebase --continue");
    await user.click(next);
    expect(planRebaseContinue).not.toHaveBeenCalled();
    // Abort Rebase stays.
    expect(screen.getByRole("button", { name: "Abort Rebase" })).toBeInTheDocument();

    current = refs("rebasing", 0);
    vi.mocked(getStatus).mockResolvedValue(conflictedStatus([]));
    act(() => invalidateRepo("/r/a", { refs: true, worktree: true }, client));
    await waitFor(() => expect(next).not.toHaveAttribute("aria-disabled"));
    await user.click(next);
    const dialog = await screen.findByRole("dialog", { name: /Run this Git command/ });
    expect(dialog).toHaveTextContent("git rebase --continue");
    expect(planRebaseContinue).toHaveBeenCalledWith("/r/a");
    await user.click(within(dialog).getByRole("button", { name: "Run" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "continue"));
  });

  describe("focus after Continue Rebase", () => {
    const continuePlan = {
      planId: "continue",
      commands: [{ args: ["rebase", "--continue"], stdinPreview: null }],
      risky: null,
    };

    async function readyToContinue() {
      current = refs("rebasing", 0);
      vi.mocked(getStatus).mockResolvedValue(conflictedStatus([]));
      vi.mocked(planRebaseContinue).mockResolvedValue(continuePlan);
      resetRepoGenerations();
      const user = userEvent.setup();
      const client = renderBanner();
      const next = await screen.findByRole("button", { name: "Continue Rebase" });
      await waitFor(() => expect(next).not.toHaveAttribute("aria-disabled"));
      return { user, client, next };
    }

    /** The run finishes the rebase; its `repo-changed` (generation 2) follows. */
    function runFinishes() {
      vi.mocked(runPlan).mockImplementation(async () => {
        current = refs("none");
        return { generation: 2 };
      });
    }
    const repoChanged = (client: ReturnType<typeof createQueryClient>) =>
      act(() => invalidateRepo("/r/a", { refs: true, worktree: true, generation: 2 }, client));

    it("gives focus to the graph once the rebase finished, after the preview", async () => {
      const { user, client } = await readyToContinue();
      runFinishes();
      act(() => screen.getByRole("button", { name: "Continue Rebase" }).focus());
      await user.keyboard("{Enter}");
      const dialog = await screen.findByRole("dialog", { name: /Run this Git command/ });
      await user.click(within(dialog).getByRole("button", { name: "Run" }));
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "continue"));
      repoChanged(client);
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(screen.getByRole("grid", { name: "Commit graph" })).toHaveFocus());
    });

    it("gives focus to the graph once the rebase finished, with no preview", async () => {
      useSettings.setState({ showCommandPreview: false });
      const { user, client, next } = await readyToContinue();
      runFinishes();
      act(() => next.focus());
      await user.keyboard("{Enter}");
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "continue"));
      repoChanged(client);
      await waitFor(() => expect(screen.getByRole("grid", { name: "Commit graph" })).toHaveFocus());
      expect(document.activeElement).not.toBe(document.body);
    });

    it("keeps focus on Continue Rebase when the rebase stops on the next conflict", async () => {
      const { user, client } = await readyToContinue();
      vi.mocked(runPlan).mockImplementation(async () => {
        current = refs("rebasing", 1);
        vi.mocked(getStatus).mockResolvedValue(conflictedStatus(["b.txt"]));
        throw { kind: "mergeConflict", message: "CONFLICT (content): b.txt" };
      });
      act(() => screen.getByRole("button", { name: "Continue Rebase" }).focus());
      await user.keyboard("{Enter}");
      const dialog = await screen.findByRole("dialog", { name: /Run this Git command/ });
      await user.click(within(dialog).getByRole("button", { name: "Run" }));
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "continue"));
      act(() => invalidateRepo("/r/a", { refs: true, worktree: true }, client));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      const next = screen.getByRole("button", { name: "Continue Rebase" });
      await waitFor(() => expect(next).toHaveAttribute("aria-disabled", "true"));
      await waitFor(() => expect(next).toHaveFocus());
    });

    it("focus handed back to the departing Continue Rebase goes on to the graph", async () => {
      const { client, next } = await readyToContinue();
      current = refs("none");
      act(() => invalidateRepo("/r/a", { refs: true, worktree: true }, client));
      // Folding away, inert: a dialog closing now may still hand focus back to it.
      await waitFor(() => expect(next.closest("[inert]")).not.toBeNull());
      act(() => next.focus());
      expect(screen.getByRole("grid", { name: "Commit graph" })).toHaveFocus();
    });

    it("says the rebase stopped, not a merge, when it stops on the next conflict", async () => {
      useSettings.setState({ showCommandPreview: false });
      const { user, next } = await readyToContinue();
      vi.mocked(runPlan).mockImplementation(async () => {
        current = refs("rebasing", 1);
        throw { kind: "mergeConflict", message: "CONFLICT (content): b.txt" };
      });
      await user.click(next);
      expect(
        await screen.findByText("Rebase stopped with conflicts in 1 file."),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Merge stopped/)).not.toBeInTheDocument();
    });
  });
});
