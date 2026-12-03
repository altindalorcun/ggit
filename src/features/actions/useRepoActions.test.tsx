import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import type { WorkingStatus } from "../../ipc/bindings/WorkingStatus";
import { appInfo } from "../../ipc/commands";
import {
  getRefs,
  getStatus,
  planCheckout,
  planDeleteBranch,
  planMerge,
  planStashPop,
  runPlan,
} from "../../ipc/repo";
import { resetGitReadiness } from "../git/useGitReady";
import { useSettings } from "../settings/store";
import { useActionDialogs } from "./dialogs";
import type { RefTarget, RepoAction } from "./registry";
import { usePalette } from "../palette/store";
import { useGitActionStore } from "./useGitAction";
import { useRepoActions, useTargetActions } from "./useRepoActions";

vi.mock("../../ipc/repo", () => ({
  getRefs: vi.fn(),
  getStatus: vi.fn(),
  planCheckout: vi.fn(),
  planDeleteBranch: vi.fn(),
  planDeleteTag: vi.fn(),
  planMerge: vi.fn(),
  planMergeAbort: vi.fn(),
  planStashApply: vi.fn(),
  planStashPop: vi.fn(),
  planStashDrop: vi.fn(),
  refreshRepository: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);
const STASH0 = "5".repeat(40);

function refs(over: Partial<RefsSnapshot> = {}): RefsSnapshot {
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    local: [
      { name: "main", target: MAIN, upstream: null, isHead: true },
      {
        name: "feat",
        target: "b".repeat(40),
        upstream: null,
        isHead: false,
      },
    ],
    remotes: [],
    tags: [],
    stashes: [{ index: 0, message: "On main: wip", target: STASH0 }],
    operation: "none",
    conflictedCount: 0,
    ...over,
  };
}

const plan: OpPlanView = { planId: "p", commands: [], risky: null };

function status(isClean: boolean): WorkingStatus {
  const entry = { path: "a.txt", oldPath: null, kind: "modified" } as const;
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    upstream: null,
    staged: [],
    unstaged: isClean ? [] : [entry],
    untracked: [],
    conflicted: [],
    needsIndexRefresh: false,
    isClean,
  };
}

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={createQueryClient()}>{children}</QueryClientProvider>;
}

/** Renders the hook and waits until refs are loaded and git is ready. */
async function targetActions(target: RefTarget) {
  const hook = renderHook(() => useTargetActions(TAB, target), { wrapper });
  await waitFor(() =>
    expect(hook.result.current[0]?.disabledReason ?? "").not.toMatch(/loading|opening|Git/i),
  );
  return hook;
}

async function repoActions() {
  const hook = renderHook(() => useRepoActions(TAB), { wrapper });
  await waitFor(() => expect(byId(hook.result.current, "refresh").disabled).toBe(false));
  await waitFor(() => expect(byId(hook.result.current, "stash").disabled).toBe(false));
  return hook;
}

function byId(actions: RepoAction[], id: string): RepoAction {
  const found = actions.find((a) => a.id === id);
  if (!found) throw new Error(`no ${id} in ${actions.map((a) => a.id).join(", ")}`);
  return found;
}

const ids = (actions: RepoAction[]) => actions.map((a) => a.id);

describe("useTargetActions", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    useGitActionStore.setState({ pending: null, busy: false });
    useActionDialogs.setState({ current: null });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue(refs());
    for (const fn of [planCheckout, planDeleteBranch, planMerge, planStashPop]) {
      vi.mocked(fn).mockReset();
      vi.mocked(fn).mockResolvedValue(plan);
    }
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  it("lists each target kind's Actions in a fixed order", async () => {
    const cases: [RefTarget, string[]][] = [
      [
        { kind: "local", name: "feat" },
        ["checkout", "merge", "newBranchHere", "newTagHere", "renameBranch", "deleteBranch"],
      ],
      [{ kind: "remote", fullName: "origin/feat" }, ["checkout", "merge", "newBranchHere"]],
      [{ kind: "tag", name: "v1" }, ["checkoutDetached", "newBranchHere", "deleteTag"]],
      [{ kind: "commit", id: "c".repeat(40) }, ["checkoutDetached", "newBranchHere", "newTagHere"]],
      [{ kind: "stash", index: 0, id: STASH0 }, ["applyStash", "popStash", "dropStash"]],
    ];
    for (const [target, expected] of cases) {
      const { result, unmount } = await targetActions(target);
      expect(ids(result.current), target.kind).toEqual(expected);
      for (const action of result.current) {
        expect(action.title, action.id).not.toBe("");
        expect(action.description, action.id).not.toBe("");
        expect(action.command, action.id).toMatch(/^git /);
      }
      unmount();
    }
  });

  it("marks delete destructive and names the branches in titles", async () => {
    const { result } = await targetActions({ kind: "local", name: "feat" });
    const actions = result.current;
    expect(byId(actions, "deleteBranch").destructive).toBe(true);
    expect(byId(actions, "checkout").destructive).toBeFalsy();
    expect(byId(actions, "merge").title).toBe("Merge feat into main");
    expect(byId(actions, "deleteBranch").command).toBe("git branch -D <branch>");
  });

  it("disables checking out (or deleting) the current branch, saying why", async () => {
    const { result } = await targetActions({ kind: "local", name: "main" });
    const checkout = byId(result.current, "checkout");
    expect(checkout.disabled).toBe(true);
    expect(checkout.disabledReason).toBe("main is already checked out.");
    expect(byId(result.current, "deleteBranch").disabled).toBe(true);
    expect(byId(result.current, "merge").disabled).toBe(true);

    checkout.perform();
    expect(planCheckout).not.toHaveBeenCalled();
  });

  it("escapes hidden characters in ref names in titles and disabled reasons", async () => {
    const name = "ma‮in";
    vi.mocked(getRefs).mockResolvedValue(
      refs({
        head: { kind: "branch", name, target: MAIN },
        local: [{ name, target: MAIN, upstream: null, isHead: true }],
      }),
    );
    const { result } = await targetActions({ kind: "local", name });
    const checkout = byId(result.current, "checkout");
    expect(checkout.disabledReason).toBe("ma\\u202ein is already checked out.");
    expect(checkout.title).toBe("Check Out ma\\u202ein");
    for (const action of result.current) {
      for (const text of [action.title, action.description, action.disabledReason ?? ""]) {
        expect(text, action.id).not.toContain("‮");
      }
    }
  });

  it("checks out, merges and deletes through useGitAction with Action parameters", async () => {
    const local = await targetActions({ kind: "local", name: "feat" });
    await act(async () => byId(local.result.current, "checkout").perform());
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "p"));
    expect(planCheckout).toHaveBeenCalledWith("/r/a", { kind: "local", name: "feat" });
    await act(async () => byId(local.result.current, "deleteBranch").perform());
    await waitFor(() => expect(planDeleteBranch).toHaveBeenCalledWith("/r/a", "feat"));
    local.unmount();

    const remote = await targetActions({ kind: "remote", fullName: "origin/feat" });
    await act(async () => byId(remote.result.current, "merge").perform());
    await waitFor(() => expect(planMerge).toHaveBeenCalledWith("/r/a", "refs/remotes/origin/feat"));
    await act(async () => byId(remote.result.current, "checkout").perform());
    await waitFor(() =>
      expect(planCheckout).toHaveBeenCalledWith("/r/a", {
        kind: "remote",
        fullName: "origin/feat",
      }),
    );
  });

  it("opens the right dialog kind for create, rename and tag", async () => {
    const target: RefTarget = { kind: "local", name: "feat" };
    const { result } = await targetActions(target);
    act(() => byId(result.current, "newBranchHere").perform());
    expect(useActionDialogs.getState().current).toMatchObject({
      tabId: TAB.id,
      dialog: { kind: "createBranch", from: target },
    });
    act(() => byId(result.current, "renameBranch").perform());
    expect(useActionDialogs.getState().current?.dialog).toEqual({
      kind: "renameBranch",
      name: "feat",
    });
    act(() => byId(result.current, "newTagHere").perform());
    expect(useActionDialogs.getState().current?.dialog).toEqual({ kind: "createTag", target });
  });

  it("disables every Action while an operation is in progress, saying which", async () => {
    vi.mocked(getRefs).mockResolvedValue(refs({ operation: "merging", conflictedCount: 2 }));
    const merging = renderHook(() => useTargetActions(TAB, { kind: "local", name: "feat" }), {
      wrapper,
    });
    await waitFor(() =>
      expect(merging.result.current[0]?.disabledReason).toBe(
        "A merge is in progress. Finish or abort it first.",
      ),
    );
    expect(merging.result.current.every((a) => a.disabled)).toBe(true);
    merging.unmount();

    vi.mocked(getRefs).mockResolvedValue(refs({ operation: "applyingMailbox" }));
    const am = renderHook(() => useTargetActions(TAB, { kind: "stash", index: 0, id: STASH0 }), {
      wrapper,
    });
    await waitFor(() =>
      expect(am.result.current[0]?.disabledReason).toBe(
        "Applying patches (git am) is in progress. Finish or abort it first.",
      ),
    );
  });
});

describe("useRepoActions", () => {
  beforeEach(() => {
    resetGitReadiness();
    useGitActionStore.setState({ pending: null, busy: false });
    useActionDialogs.setState({ current: null });
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue(refs());
    vi.mocked(planStashPop).mockReset();
    vi.mocked(planStashPop).mockResolvedValue(plan);
    vi.mocked(getStatus).mockReset();
    vi.mocked(getStatus).mockResolvedValue(status(false));
  });

  it("disables Stash on a clean working tree, saying why", async () => {
    vi.mocked(getStatus).mockResolvedValue(status(true));
    const { result } = renderHook(() => useRepoActions(TAB), { wrapper });
    await waitFor(() => expect(byId(result.current, "stash").disabled).toBe(true));
    await waitFor(() =>
      expect(byId(result.current, "stash").disabledReason).toBe(
        "There are no local changes to stash.",
      ),
    );
    act(() => byId(result.current, "stash").perform());
    expect(useActionDialogs.getState().current).toBeNull();
  });

  it("lists the global Actions with their shortcuts from the shortcut table", async () => {
    const { result } = await repoActions();
    expect(ids(result.current)).toEqual([
      "pull",
      "push",
      "forcePush",
      "fetch",
      "newBranch",
      "newBranchFrom",
      "checkoutBranch",
      "branchActions",
      "tagActions",
      "stashActions",
      "stash",
      "popStash",
      "mergeInto",
      "addRemote",
      "commandPalette",
      "toggleCommandLog",
      "toggleCommandPreview",
      "refresh",
      "openRepository",
      "cloneRepository",
      "newRepository",
      "newTab",
    ]);
    expect(byId(result.current, "fetch").shortcut).toBe("Mod+Shift+F");
    expect(byId(result.current, "pull").shortcut).toBe("Mod+Shift+L");
    expect(byId(result.current, "push").shortcut).toBe("Mod+Shift+U");
    expect(byId(result.current, "newBranch").shortcut).toBe("Mod+Shift+N");
    expect(byId(result.current, "stash").shortcut).toBe("Mod+Shift+S");
    expect(byId(result.current, "popStash").shortcut).toBe("Mod+Shift+P");
    expect(byId(result.current, "commandPalette").shortcut).toBe("Mod+K");
    expect(byId(result.current, "toggleCommandLog").shortcut).toBe("Mod+J");
    expect(byId(result.current, "openRepository").shortcut).toBe("Mod+O");
    expect(byId(result.current, "newTab").shortcut).toBe("Mod+T");
  });

  it("opens the palette at each picker's step", async () => {
    const { result } = await repoActions();
    const cases = [
      ["newBranchFrom", "createBranch"],
      ["checkoutBranch", "checkout"],
      ["mergeInto", "merge"],
    ] as const;
    for (const [id, step] of cases) {
      act(() => usePalette.getState().close());
      act(() => byId(result.current, id).perform());
      expect(usePalette.getState().step, id).toBe(step);
    }
    expect(byId(result.current, "checkoutBranch").command).toBe("git switch <branch>");
    act(() => usePalette.getState().close());
  });

  it("pops the newest stash by index 0 and its commit id", async () => {
    const { result } = await repoActions();
    await act(async () => byId(result.current, "popStash").perform());
    await waitFor(() => expect(planStashPop).toHaveBeenCalledWith("/r/a", 0, STASH0));
  });

  it("disables Pop when there are no stashes", async () => {
    vi.mocked(getRefs).mockResolvedValue(refs({ stashes: [] }));
    const { result } = await repoActions();
    const pop = byId(result.current, "popStash");
    expect(pop.disabled).toBe(true);
    expect(pop.disabledReason).toBe("There are no stashes.");
  });

  it("opens the new-branch dialog from HEAD and the stash dialog", async () => {
    const { result } = await repoActions();
    act(() => byId(result.current, "newBranch").perform());
    expect(useActionDialogs.getState().current?.dialog).toEqual({
      kind: "createBranch",
      from: { kind: "local", name: "main" },
    });
    act(() => byId(result.current, "stash").perform());
    expect(useActionDialogs.getState().current?.dialog).toEqual({ kind: "stash" });
  });

  it("offers Abort Merge, and only it, while a merge is in progress", async () => {
    vi.mocked(getRefs).mockResolvedValue(refs({ operation: "merging" }));
    const { result } = renderHook(() => useRepoActions(TAB), { wrapper });
    await waitFor(() => expect(ids(result.current)).toContain("abortMerge"));
    await waitFor(() => expect(byId(result.current, "abortMerge").disabled).toBe(false));
    const order = ids(result.current);
    expect(order.indexOf("abortMerge")).toBe(order.indexOf("mergeInto") + 1);
    expect(byId(result.current, "abortMerge").command).toBe("git merge --abort");
    for (const id of ["newBranch", "stash", "popStash", "mergeInto"]) {
      expect(byId(result.current, id).disabledReason, id).toMatch(/merge is in progress/);
    }
    expect(byId(result.current, "refresh").disabled).toBe(false);
  });
});
