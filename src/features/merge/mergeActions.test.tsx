import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { toast, Toaster } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { CommitDetail } from "../../ipc/bindings/CommitDetail";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import {
  getCommitDetail,
  getRefs,
  planMerge,
  planStashApply,
  planStashPop,
  runPlan,
} from "../../ipc/repo";
import type { RepoAction } from "../actions/registry";
import { useGitActionStore } from "../actions/useGitAction";
import { useTargetActions } from "../actions/useRepoActions";
import { resetGitReadiness } from "../git/useGitReady";
import { resetRepoGenerations } from "../repo/generation";
import { invalidateRepo } from "../repo/invalidateRepo";
import { useSettings } from "../settings/store";

vi.mock("../../ipc/repo", () => ({
  getCommitDetail: vi.fn(),
  getRefs: vi.fn(),
  planMerge: vi.fn(),
  planStashApply: vi.fn(),
  planStashPop: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);
const FEAT = "b".repeat(40);
const MERGE = "d".repeat(40);
const STASH0 = "5".repeat(40);

function refs(over: Partial<RefsSnapshot> = {}): RefsSnapshot {
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    local: [
      { name: "main", target: MAIN, upstream: null, isHead: true },
      { name: "feat", target: FEAT, upstream: null, isHead: false },
    ],
    remotes: [],
    tags: [],
    stashes: [{ index: 0, message: "On main: wip", target: STASH0 }],
    operation: "none",
    conflictedCount: 0,
    ...over,
  };
}

function detail(id: string, parents: string[]): CommitDetail {
  return {
    id,
    parents,
    message: "x",
    authorName: "A",
    authorEmail: "a@example.com",
    authorTime: 0,
    committerName: "A",
    committerEmail: "a@example.com",
    committerTime: 0,
    files: [],
  };
}

const plan: OpPlanView = { planId: "p", commands: [], risky: null };

/** What `get_refs` answers; a run moves it to `after` (as git and `repo-changed` would). */
let current: RefsSnapshot;

/** The query client of the latest `wrapper`, which `repo-changed` refreshes. */
let client = createQueryClient();

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      {children}
      <Toaster dismissLabel="Dismiss" />
    </QueryClientProvider>
  );
}

function byId(actions: RepoAction[], id: string): RepoAction {
  const found = actions.find((a) => a.id === id);
  if (!found) throw new Error(`no ${id}`);
  return found;
}

async function perform(target: Parameters<typeof useTargetActions>[1], id: string) {
  const hook = renderHook(() => useTargetActions(TAB, target), { wrapper });
  await waitFor(() => expect(byId(hook.result.current, id).disabled).toBe(false));
  await act(async () => byId(hook.result.current, id).perform());
  return hook;
}

const mergeFeat = () => perform({ kind: "local", name: "feat" }, "merge");

describe("merge and stash outcomes", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    act(() => toast.dismiss());
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    client = createQueryClient();
    resetRepoGenerations();
    current = refs();
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockImplementation(async () => current);
    vi.mocked(getCommitDetail).mockReset();
    for (const fn of [planMerge, planStashApply, planStashPop]) {
      vi.mocked(fn).mockReset();
      vi.mocked(fn).mockResolvedValue(plan);
    }
    vi.mocked(runPlan).mockReset();
  });

  function runMovesHeadTo(head: string, over: Partial<RefsSnapshot> = {}) {
    vi.mocked(runPlan).mockImplementation(async () => {
      current = refs({ head: { kind: "branch", name: "main", target: head }, ...over });
      return { generation: 2 };
    });
  }

  it("says a fast-forward moved the branch to the new commit", async () => {
    runMovesHeadTo(FEAT);
    vi.mocked(getCommitDetail).mockResolvedValue(detail(FEAT, [MAIN]));
    await mergeFeat();
    expect(planMerge).toHaveBeenCalledWith("/r/a", "refs/heads/feat");
    expect(await screen.findByText("Fast-forwarded to bbbbbbb")).toBeInTheDocument();
    expect(getCommitDetail).toHaveBeenCalledWith("/r/a", FEAT);
  });

  it("says a merge commit merged the source", async () => {
    runMovesHeadTo(MERGE);
    vi.mocked(getCommitDetail).mockResolvedValue(detail(MERGE, [MAIN, FEAT]));
    await mergeFeat();
    expect(await screen.findByText("Merged feat")).toBeInTheDocument();
    expect(screen.queryByText(/Fast-forwarded/)).not.toBeInTheDocument();
  });

  it("says when there was nothing to merge", async () => {
    runMovesHeadTo(MAIN);
    await mergeFeat();
    expect(await screen.findByText("Already up to date")).toBeInTheDocument();
    expect(getCommitDetail).not.toHaveBeenCalled();
  });

  it("judges against HEAD read fresh, not the cached refs (HEAD moved outside ggit)", async () => {
    const hook = renderHook(() => useTargetActions(TAB, { kind: "local", name: "feat" }), {
      wrapper,
    });
    await waitFor(() => expect(byId(hook.result.current, "merge").disabled).toBe(false));
    // A terminal fast-forwards main to feat; no refresh has reached the cache yet.
    current = refs({ head: { kind: "branch", name: "main", target: FEAT } });
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
    vi.mocked(getCommitDetail).mockResolvedValue(detail(FEAT, [MAIN]));
    await act(async () => byId(hook.result.current, "merge").perform());
    expect(await screen.findByText("Already up to date")).toBeInTheDocument();
    expect(screen.queryByText(/Fast-forwarded/)).not.toBeInTheDocument();
  });

  it("escapes the source name in the toast", async () => {
    const name = "fe‮at";
    current = refs({
      local: [
        { name: "main", target: MAIN, upstream: null, isHead: true },
        { name, target: FEAT, upstream: null, isHead: false },
      ],
    });
    vi.mocked(runPlan).mockImplementation(async () => {
      current = { ...current, head: { kind: "branch", name: "main", target: MERGE } };
      return { generation: 2 };
    });
    vi.mocked(getCommitDetail).mockResolvedValue(detail(MERGE, [MAIN, FEAT]));
    await perform({ kind: "local", name }, "merge");
    expect(await screen.findByText("Merged fe\\u202eat")).toBeInTheDocument();
  });

  it("treats a merge conflict as a state, not an error: no error toast, a calm count", async () => {
    vi.mocked(runPlan).mockImplementation(async () => {
      current = refs({ operation: "merging", conflictedCount: 2 });
      throw { kind: "mergeConflict", message: "CONFLICT (content): Merge conflict in a.txt" };
    });
    await mergeFeat();
    expect(await screen.findByText("Merge stopped with conflicts in 2 files.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/Resolve them to continue/)).not.toBeInTheDocument();
  });

  it("leaves out the count when the refs can't be read after a conflict", async () => {
    vi.mocked(runPlan).mockImplementation(async () => {
      vi.mocked(getRefs).mockRejectedValue({ kind: "io", message: "gone" });
      throw { kind: "mergeConflict", message: "CONFLICT (content): Merge conflict in a.txt" };
    });
    await mergeFeat();
    expect(await screen.findByText("Merge stopped with conflicts.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  describe("reads the refs at most once before and once after a merge", () => {
    /** `repo-changed` for the merge's own invalidation (generation 2). */
    const repoChanged = () =>
      invalidateRepo("/r/a", { refs: true, worktree: true, generation: 2 }, client);

    /** Performs Merge feat, counting `get_refs` calls from the click on. */
    async function mergeAndCountReads() {
      const hook = renderHook(() => useTargetActions(TAB, { kind: "local", name: "feat" }), {
        wrapper,
      });
      await waitFor(() => expect(byId(hook.result.current, "merge").disabled).toBe(false));
      vi.mocked(getRefs).mockClear();
      await act(async () => byId(hook.result.current, "merge").perform());
    }

    it("shares the refresh repo-changed started when it arrives before the run returns", async () => {
      vi.mocked(getCommitDetail).mockResolvedValue(detail(FEAT, [MAIN]));
      vi.mocked(runPlan).mockImplementation(async () => {
        current = refs({ head: { kind: "branch", name: "main", target: FEAT } });
        repoChanged();
        return { generation: 2 };
      });
      await mergeAndCountReads();
      expect(await screen.findByText("Fast-forwarded to bbbbbbb")).toBeInTheDocument();
      expect(getRefs).toHaveBeenCalledTimes(2);
    });

    it("skips the refresh repo-changed asks for when the read after already covers it", async () => {
      vi.mocked(getCommitDetail).mockResolvedValue(detail(FEAT, [MAIN]));
      runMovesHeadTo(FEAT);
      await mergeAndCountReads();
      expect(await screen.findByText("Fast-forwarded to bbbbbbb")).toBeInTheDocument();
      await act(async () => repoChanged());
      expect(getRefs).toHaveBeenCalledTimes(2);
      // The cache already holds the refs read after the merge.
      expect(client.getQueryData(["refs", "/r/a"])).toEqual(current);
    });

    it("counts a conflict from the refresh repo-changed started", async () => {
      vi.mocked(runPlan).mockImplementation(async () => {
        current = refs({ operation: "merging", conflictedCount: 3 });
        repoChanged();
        throw { kind: "mergeConflict", message: "CONFLICT (content): Merge conflict in a.txt" };
      });
      await mergeAndCountReads();
      expect(
        await screen.findByText("Merge stopped with conflicts in 3 files."),
      ).toBeInTheDocument();
      expect(getRefs).toHaveBeenCalledTimes(2);
    });
  });

  it("says a conflicting stash was kept and its conflicts are in the working tree", async () => {
    // A modify/delete pop: git reports it on stdout only, so the message the backend
    // sends starts with its own prefix, not with the CONFLICT line. The kind decides.
    vi.mocked(runPlan).mockRejectedValue({
      kind: "stashConflict",
      message:
        "git exited with code 1: CONFLICT (modify/delete): a.txt deleted in Updated upstream and modified in Stashed changes.\nThe stash entry is kept in case you need it again.",
    });
    await perform({ kind: "stash", index: 0, id: STASH0 }, "popStash");
    expect(planStashPop).toHaveBeenCalledWith("/r/a", 0, STASH0);
    expect(
      await screen.findByText(
        "The stash was kept. Its changes conflict with your files; the conflicts are marked in the working tree.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says a stash git refused to apply over local changes wasn't applied, naming the files", async () => {
    vi.mocked(runPlan).mockRejectedValue({
      kind: "stashBlocked",
      message:
        "git exited with code 1: error: Your local changes to the following files would be overwritten by merge:\n\ta.txt\n\tb‮c.txt\nPlease commit your changes or stash them before you merge.\nAborting",
    });
    await perform({ kind: "stash", index: 0, id: STASH0 }, "applyStash");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The stash wasn't applied: local changes to a.txt, b\\u202ec.txt would be overwritten. The stash is still in the list.",
    );
    expect(screen.queryByText(/conflicts are marked/)).not.toBeInTheDocument();
  });

  it("says a blocked stash wasn't applied even when git named no files", async () => {
    vi.mocked(runPlan).mockRejectedValue({ kind: "stashBlocked", message: "" });
    await perform({ kind: "stash", index: 0, id: STASH0 }, "popStash");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The stash wasn't applied: local changes to these files would be overwritten. The stash is still in the list.",
    );
  });
});
