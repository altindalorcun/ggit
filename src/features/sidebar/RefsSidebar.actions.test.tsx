import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { toast, Toaster } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { BranchDivergence } from "../../ipc/bindings/BranchDivergence";
import type { LocalBranch } from "../../ipc/bindings/LocalBranch";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import {
  getBranchDivergence,
  getRefs,
  planCheckout,
  planDeleteBranch,
  runPlan,
} from "../../ipc/repo";
import { useActionDialogs } from "../actions/dialogs";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { useSelection } from "../graph/selection";
import { useSettings } from "../settings/store";
import { RefsSidebar } from "./RefsSidebar";
import { useSidebar } from "./store";

vi.mock("../../ipc/repo", () => ({
  findCommitRow: vi.fn(),
  getBranchDivergence: vi.fn(),
  getRefs: vi.fn(),
  planCheckout: vi.fn(),
  planDeleteBranch: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);
const FEAT = "b".repeat(40);
const OTHER = "c".repeat(40);

function branch(name: string, target: string, over: Partial<LocalBranch> = {}): LocalBranch {
  return { name, target, upstream: null, isHead: false, ...over };
}

function refs(over: Partial<RefsSnapshot> = {}): RefsSnapshot {
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    local: [branch("main", MAIN, { isHead: true }), branch("feat", FEAT)],
    remotes: [],
    tags: [],
    stashes: [],
    operation: "none",
    conflictedCount: 0,
    ...over,
  };
}

const plan: OpPlanView = { planId: "p", commands: [], risky: null };

function renderSidebar() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RefsSidebar tab={TAB} />
      <GitActionHost />
      <Toaster dismissLabel="Dismiss" />
    </QueryClientProvider>,
  );
}

async function localRow(name: RegExp | string) {
  const local = await screen.findByRole("group", { name: /Local/ });
  return within(local).findByRole("button", { name });
}

describe("RefsSidebar actions", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    localStorage.clear();
    resetGitReadiness();
    act(() => toast.dismiss());
    useSidebar.setState({ collapsed: {}, filterByTab: {} });
    useSelection.setState({ selectedByTab: {} });
    useActionDialogs.setState({ current: null });
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue(refs());
    vi.mocked(getBranchDivergence).mockReset();
    vi.mocked(getBranchDivergence).mockResolvedValue([]);
    for (const fn of [planCheckout, planDeleteBranch]) {
      vi.mocked(fn).mockReset();
      vi.mocked(fn).mockResolvedValue(plan);
    }
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  it("checks out a local branch on double-click and on Enter", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const feat = await localRow("feat");
    // Git must be ready before the Action runs.
    await waitFor(() => expect(appInfo).toHaveBeenCalled());

    await user.dblClick(feat);
    await waitFor(() =>
      expect(planCheckout).toHaveBeenCalledWith("/r/a", { kind: "local", name: "feat" }),
    );
    await waitFor(() => expect(runPlan).toHaveBeenCalledTimes(1));

    vi.mocked(planCheckout).mockClear();
    feat.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(planCheckout).toHaveBeenCalledWith("/r/a", { kind: "local", name: "feat" }),
    );
  });

  it("does nothing on double-click of the branch already checked out", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    await user.dblClick(await localRow(/^main/));
    expect(planCheckout).not.toHaveBeenCalled();
  });

  it("lists the branch's Actions in its context menu and its More menu", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const feat = await localRow("feat");
    await user.pointer({ keys: "[MouseRight]", target: feat });
    const titles = within(await screen.findByRole("menu"))
      .getAllByRole("menuitem")
      .map((i) => i.textContent);
    expect(titles).toEqual([
      "Check Out feat",
      "Merge feat into main",
      "Create Branch Here…",
      "Create Tag Here…",
      "Rename feat…",
      "Delete feat…",
    ]);
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "More actions for feat" }));
    expect(within(await screen.findByRole("menu")).getAllByRole("menuitem")).toHaveLength(6);
  });

  it("asks before deleting a branch, saying how many commits only it has", async () => {
    const user = userEvent.setup();
    vi.mocked(planDeleteBranch).mockResolvedValue({
      planId: "del",
      commands: [{ args: ["branch", "-D", "feat"], stdinPreview: null }],
      risky: { kind: "deleteBranch", name: "feat", uniqueCommits: 3 },
    });
    renderSidebar();
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    await user.click(await screen.findByRole("button", { name: "More actions for feat" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete feat…" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("3 commits on feat are not on any other branch");
    expect(planDeleteBranch).toHaveBeenCalledWith("/r/a", "feat");
    expect(runPlan).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Delete branch" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "del"));
  });

  it("warns how many commits a checkout leaves behind on a detached HEAD", async () => {
    const user = userEvent.setup();
    vi.mocked(getRefs).mockResolvedValue(
      refs({
        head: { kind: "detached", target: OTHER },
        local: [branch("main", MAIN), branch("feat", FEAT)],
      }),
    );
    vi.mocked(planCheckout).mockResolvedValue({
      planId: "co",
      commands: [{ args: ["switch", "main"], stdinPreview: null }],
      risky: { kind: "leaveCommits", count: 2, head: "ccccccc" },
    });
    renderSidebar();
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    await user.dblClick(await localRow("main"));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "2 commits on the detached HEAD (ccccccc) are not on any branch and will be left behind.",
    );
    expect(within(dialog).getByRole("button", { name: "Check out anyway" })).toBeInTheDocument();
  });

  it("lists the files a refused checkout would overwrite and offers to stash them", async () => {
    const user = userEvent.setup();
    const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g‮h.ts"];
    const stderr = [
      "error: Your local changes to the following files would be overwritten by checkout:",
      ...files.map((f) => `\t${f}`),
      "Please commit your changes or stash them before you switch branches.",
      "Aborting",
    ].join("\n");
    vi.mocked(runPlan).mockRejectedValue({ kind: "checkoutConflict", message: stderr });
    renderSidebar();
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    await user.dblClick(await localRow("feat"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("a.ts, b.ts, c.ts, d.ts, e.ts and 2 more files");
    expect(alert).toHaveTextContent("Commit or stash your changes, then try again.");
    expect(alert.textContent).not.toContain("‮");

    // git's own words stay one click away.
    await user.click(within(alert).getByRole("button", { name: "Details" }));
    expect(within(alert).getByText(/Please commit your changes/)).toBeVisible();

    await user.click(within(alert).getByRole("button", { name: "Stash changes" }));
    expect(useActionDialogs.getState().current).toEqual({
      tabId: TAB.id,
      dialog: { kind: "stash" },
    });
  });

  it("escapes hidden characters in the files a refused checkout names", async () => {
    const user = userEvent.setup();
    const stderr = [
      "error: Your local changes to the following files would be overwritten by checkout:",
      "\tg‮h.ts",
      "Please commit your changes or stash them before you switch branches.",
    ].join("\n");
    vi.mocked(runPlan).mockRejectedValue({ kind: "checkoutConflict", message: stderr });
    renderSidebar();
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    await user.dblClick(await localRow("feat"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("g\\u202eh.ts");
  });

  it("translates other refusals", async () => {
    const user = userEvent.setup();
    vi.mocked(runPlan).mockRejectedValue({
      kind: "branchCheckedOut",
      message: "fatal: 'feat' is already used by worktree at '/w'",
    });
    renderSidebar();
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    await user.dblClick(await localRow("feat"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This branch is checked out in another worktree.",
    );
  });

  describe("graph selection after a checkout", () => {
    it("follows HEAD when HEAD's commit was selected", async () => {
      const user = userEvent.setup();
      useSelection.getState().select(TAB.id, MAIN);
      renderSidebar();
      await waitFor(() => expect(appInfo).toHaveBeenCalled());
      const feat = await localRow("feat");
      vi.mocked(getRefs).mockResolvedValue(
        refs({
          head: { kind: "branch", name: "feat", target: FEAT },
          local: [branch("main", MAIN), branch("feat", FEAT, { isHead: true })],
        }),
      );
      // Enter: a click would select the branch's commit itself.
      feat.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(useSelection.getState().selectedByTab[TAB.id]).toBe(FEAT));
    });

    it("keeps a selection that was not HEAD's commit", async () => {
      const user = userEvent.setup();
      useSelection.getState().select(TAB.id, OTHER);
      renderSidebar();
      await waitFor(() => expect(appInfo).toHaveBeenCalled());
      const feat = await localRow("feat");
      vi.mocked(getRefs).mockResolvedValue(
        refs({ head: { kind: "branch", name: "feat", target: FEAT } }),
      );
      feat.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(runPlan).toHaveBeenCalled());
      await act(async () => {});
      expect(useSelection.getState().selectedByTab[TAB.id]).toBe(OTHER);
    });

    it("never moves a selection the user changed while the checkout ran", async () => {
      const user = userEvent.setup();
      useSelection.getState().select(TAB.id, MAIN);
      let finish: () => void = () => {};
      vi.mocked(runPlan).mockImplementation(
        () => new Promise((resolve) => (finish = () => resolve({ generation: 2 }))),
      );
      renderSidebar();
      await waitFor(() => expect(appInfo).toHaveBeenCalled());
      const feat = await localRow("feat");
      vi.mocked(getRefs).mockResolvedValue(
        refs({ head: { kind: "branch", name: "feat", target: FEAT } }),
      );
      feat.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(runPlan).toHaveBeenCalled());
      act(() => useSelection.getState().select(TAB.id, OTHER));
      await act(async () => finish());
      await act(async () => {});
      expect(useSelection.getState().selectedByTab[TAB.id]).toBe(OTHER);
    });
  });

  describe("ahead/behind badge", () => {
    const tracked = refs({
      local: [
        branch("main", MAIN, { isHead: true, upstream: "origin/main" }),
        branch("feat", FEAT, { upstream: "origin/fe‮at" }),
      ],
    });
    const counts = (ahead: number | null, behind: number | null): BranchDivergence[] => [
      { name: "feat", upstream: "origin/fe‮at", ahead: 0, behind: 4 },
      { name: "main", upstream: "origin/main", ahead, behind },
    ];

    beforeEach(() => {
      vi.mocked(getRefs).mockResolvedValue(tracked);
    });

    it("names the counts and the upstream", async () => {
      vi.mocked(getBranchDivergence).mockResolvedValue(counts(2, 1));
      renderSidebar();
      const main = await localRow(/^main/);
      await waitFor(() =>
        expect(main).toHaveAccessibleName(
          "main, current branch, 2 commits ahead, 1 behind origin/main",
        ),
      );
      expect(main).toHaveTextContent("↑2↓1");
      // Only the side that differs, and the upstream escaped.
      const feat = await localRow(/^feat/);
      expect(feat).toHaveAccessibleName("feat, 4 commits behind origin/fe\\u202eat");
      expect(feat).toHaveTextContent("↓4");
      expect(feat).not.toHaveTextContent("↑");
    });

    it("renders the rows before the counts arrive, then adds the badges", async () => {
      let resolve: (d: BranchDivergence[]) => void = () => {};
      vi.mocked(getBranchDivergence).mockReturnValue(
        new Promise((r) => {
          resolve = r;
        }),
      );
      renderSidebar();
      const main = await localRow(/^main/);
      expect(main).toHaveAccessibleName("main, current branch");
      expect(main).not.toHaveTextContent("↑");
      expect(getBranchDivergence).toHaveBeenCalledWith("/r/a");
      await act(async () => resolve(counts(2, 1)));
      await waitFor(() => expect(main).toHaveTextContent("↑2↓1"));
    });

    it("shows a capped count as 10,000+, like the Risky dialog", async () => {
      vi.mocked(getBranchDivergence).mockResolvedValue(counts(1, 10_000));
      renderSidebar();
      const main = await localRow(/^main/);
      await waitFor(() => expect(main).toHaveTextContent("↑1↓10,000+"));
      expect(main).toHaveAccessibleName(
        "main, current branch, 1 commit ahead, 10,000+ behind origin/main",
      );
    });

    it("ignores counts for an upstream the row no longer tracks", async () => {
      vi.mocked(getBranchDivergence).mockResolvedValue([
        { name: "main", upstream: "origin/old", ahead: 3, behind: 0 },
      ]);
      renderSidebar();
      const main = await localRow(/^main/);
      await act(async () => {});
      expect(main).toHaveAccessibleName("main, current branch");
    });

    it("stays with a focused row, and with its More menu open", async () => {
      const user = userEvent.setup();
      vi.mocked(getBranchDivergence).mockResolvedValue(counts(2, 1));
      renderSidebar();
      const main = await localRow(/^main/);
      const label = "main, current branch, 2 commits ahead, 1 behind origin/main";
      await waitFor(() => expect(main).toHaveAccessibleName(label));
      main.focus();
      expect(main).toHaveTextContent("↑2↓1");

      await user.click(screen.getByRole("button", { name: "More actions for main" }));
      expect(await screen.findByRole("menu")).toBeInTheDocument();
      expect(main).toHaveAccessibleName(label);
      expect(main).toHaveTextContent("↑2↓1");
    });

    it("hides when in sync or not known", async () => {
      vi.mocked(getBranchDivergence).mockResolvedValue(counts(0, 0));
      renderSidebar();
      const main = await localRow(/^main/);
      await waitFor(() =>
        expect(screen.getByRole("button", { name: /^feat/ })).toHaveTextContent("↓4"),
      );
      expect(main).toHaveAccessibleName("main, current branch");

      vi.mocked(getBranchDivergence).mockResolvedValue(counts(null, null));
      renderSidebar();
      await waitFor(() => expect(screen.getAllByRole("button", { name: /^feat/ })).toHaveLength(2));
      const mains = await screen.findAllByRole("button", { name: /^main/ });
      const last = mains[mains.length - 1];
      expect(last).toHaveAccessibleName("main, current branch");
      expect(last).not.toHaveTextContent("↑");
    });
  });
});
