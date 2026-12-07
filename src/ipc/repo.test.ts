import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import type { CommitRow } from "./bindings/CommitRow";
import type { ConflictFile } from "./bindings/ConflictFile";
import type { DetachedResult } from "./bindings/DetachedResult";
import type { ExecResult } from "./bindings/ExecResult";
import type { MergetoolConfig } from "./bindings/MergetoolConfig";
import type { OperationState } from "./bindings/OperationState";
import type { OpPlanView } from "./bindings/OpPlanView";
import type { RepoChanged } from "./bindings/RepoChanged";
import type { UrlCheck } from "./bindings/UrlCheck";
import {
  cancelPlan,
  checkUrl,
  closeRepository,
  findCommitRow,
  getCommitDetail,
  getConflict,
  getMergetoolConfig,
  getOperationState,
  getBranchDivergence,
  getFileDiff,
  getGraphPage,
  getRefs,
  getStashDetail,
  getStashFileDiff,
  getStatus,
  getWorktreeDiff,
  openRepository,
  planAddRemote,
  planClone,
  planCommit,
  planDiscard,
  planDiscardHunk,
  planFetchAll,
  planInit,
  planMarkResolved,
  openInEditor,
  planMergetool,
  revealInFolder,
  planPull,
  planPush,
  planRebaseAbort,
  planRebaseContinue,
  planRememberPull,
  planRemoveRemote,
  planResolveHunks,
  planResolveText,
  planStage,
  planStageHunk,
  planTakeSide,
  planUnstage,
  planUnstageHunk,
  refreshRepository,
  runDetachedPlan,
  runPlan,
} from "./repo";

interface Call {
  cmd: string;
  args: unknown;
}

function record(result: unknown = null): Call[] {
  const calls: Call[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return result;
  });
  return calls;
}

describe("repo ipc wrappers", () => {
  afterEach(() => clearMocks());

  it("openRepository", async () => {
    const calls = record();
    await openRepository("/r");
    expect(calls).toEqual([{ cmd: "open_repository", args: { path: "/r" } }]);
  });

  it("closeRepository", async () => {
    const calls = record();
    await closeRepository("/r");
    expect(calls).toEqual([{ cmd: "close_repository", args: { id: "/r" } }]);
  });

  it("getRefs", async () => {
    const calls = record();
    await getRefs("/r");
    expect(calls).toEqual([{ cmd: "get_refs", args: { id: "/r" } }]);
  });

  it("getGraphPage", async () => {
    const calls = record();
    await getGraphPage("/r", 10, 200);
    expect(calls).toEqual([{ cmd: "get_graph_page", args: { id: "/r", start: 10, count: 200 } }]);
  });

  it("getCommitDetail uses camelCase commitId", async () => {
    const calls = record();
    await getCommitDetail("/r", "abc");
    expect(calls).toEqual([{ cmd: "get_commit_detail", args: { id: "/r", commitId: "abc" } }]);
  });

  it("getFileDiff", async () => {
    const calls = record();
    await getFileDiff("/r", "abc", "a.txt");
    expect(calls).toEqual([
      { cmd: "get_file_diff", args: { id: "/r", commitId: "abc", path: "a.txt" } },
    ]);
  });

  it("getBranchDivergence, getStashDetail and getStashFileDiff", async () => {
    const calls = record([]);
    await getBranchDivergence("/r");
    await getStashDetail("/r", "s1");
    await getStashFileDiff("/r", "s1", "new.txt");
    expect(calls).toEqual([
      { cmd: "get_branch_divergence", args: { id: "/r" } },
      { cmd: "get_stash_detail", args: { id: "/r", stashId: "s1" } },
      { cmd: "get_stash_file_diff", args: { id: "/r", stashId: "s1", path: "new.txt" } },
    ]);
  });

  it("refreshRepository resolves the repo-changed payload", async () => {
    const changed: RepoChanged = {
      repoId: "/r",
      generation: 7,
      graphGeneration: 7,
      refs: true,
      worktree: true,
      config: true,
    };
    const calls = record(changed);
    await expect(refreshRepository("/r")).resolves.toEqual(changed);
    expect(calls).toEqual([{ cmd: "refresh_repository", args: { id: "/r" } }]);
  });

  it("findCommitRow resolves the row (or null) with its graph generation", async () => {
    const found: CommitRow = { row: 3, graphGeneration: 5 };
    const calls = record(found);
    await expect(findCommitRow("/r", "abc")).resolves.toEqual(found);
    expect(calls).toEqual([{ cmd: "find_commit_row", args: { id: "/r", commitId: "abc" } }]);
    clearMocks();
    record({ row: null, graphGeneration: 5 });
    await expect(findCommitRow("/r", "zzz")).resolves.toEqual({ row: null, graphGeneration: 5 });
  });
});

describe("working-copy ipc wrappers", () => {
  afterEach(() => clearMocks());

  const plan: OpPlanView = {
    planId: "0123456789abcdef0123456789abcdef",
    commands: [{ args: ["--literal-pathspecs", "add", "--", "a.txt"], stdinPreview: null }],
    risky: null,
  };

  it("getStatus", async () => {
    const calls = record();
    await getStatus("/r");
    expect(calls).toEqual([{ cmd: "get_status", args: { id: "/r" } }]);
  });

  it("getWorktreeDiff", async () => {
    const calls = record();
    await getWorktreeDiff("/r", "a.txt", "unstaged");
    expect(calls).toEqual([
      { cmd: "get_worktree_diff", args: { id: "/r", path: "a.txt", side: "unstaged" } },
    ]);
  });

  it("planStage / planUnstage / planDiscard send paths and resolve the plan view", async () => {
    const calls = record(plan);
    await expect(planStage("/r", ["a.txt", "b.txt"])).resolves.toEqual(plan);
    await planUnstage("/r", ["a.txt"]);
    await planDiscard("/r", ["c.txt"]);
    expect(calls).toEqual([
      { cmd: "plan_stage", args: { id: "/r", paths: ["a.txt", "b.txt"] } },
      { cmd: "plan_unstage", args: { id: "/r", paths: ["a.txt"] } },
      { cmd: "plan_discard", args: { id: "/r", paths: ["c.txt"] } },
    ]);
  });

  it("hunk plans send camelCase hunkIndex and expectedHeader", async () => {
    const calls = record(plan);
    await planStageHunk("/r", "a.txt", "untracked", 2, "@@ -0,0 +1,3 @@");
    await planUnstageHunk("/r", "a.txt", 0, "@@ -1 +1 @@");
    await planDiscardHunk("/r", "a.txt", 1, "@@ -5,7 +5,7 @@");
    expect(calls).toEqual([
      {
        cmd: "plan_stage_hunk",
        args: {
          id: "/r",
          path: "a.txt",
          side: "untracked",
          hunkIndex: 2,
          expectedHeader: "@@ -0,0 +1,3 @@",
        },
      },
      {
        cmd: "plan_unstage_hunk",
        args: { id: "/r", path: "a.txt", hunkIndex: 0, expectedHeader: "@@ -1 +1 @@" },
      },
      {
        cmd: "plan_discard_hunk",
        args: { id: "/r", path: "a.txt", hunkIndex: 1, expectedHeader: "@@ -5,7 +5,7 @@" },
      },
    ]);
  });

  it("planCommit", async () => {
    const calls = record(plan);
    await planCommit("/r", "subject\n\nbody", true);
    expect(calls).toEqual([
      { cmd: "plan_commit", args: { id: "/r", message: "subject\n\nbody", amend: true } },
    ]);
  });

  it("runPlan sends only the plan id and resolves the generation", async () => {
    const result: ExecResult = { generation: 42 };
    const calls = record(result);
    await expect(runPlan("/r", plan.planId)).resolves.toEqual(result);
    expect(calls).toEqual([{ cmd: "run_plan", args: { id: "/r", planId: plan.planId } }]);
  });
});

describe("network ipc wrappers", () => {
  afterEach(() => clearMocks());

  const plan: OpPlanView = {
    planId: "fedcba9876543210fedcba9876543210",
    commands: [{ args: ["-c", "protocol.ext.allow=never", "fetch", "--all"], stdinPreview: null }],
    risky: null,
  };

  it("repository-bound network and remote plans send camelCase parameters", async () => {
    const calls = record(plan);
    await expect(planFetchAll("/r")).resolves.toEqual(plan);
    await planPull("/r", "ffOnly");
    await planRememberPull("/r", true);
    await planPush("/r", null, false);
    await planPush("/r", "upstream", true);
    await planAddRemote("/r", "up", "https://example.com/r.git");
    await planRemoveRemote("/r", "up");
    await planRebaseAbort("/r");
    expect(calls).toEqual([
      { cmd: "plan_fetch_all", args: { id: "/r" } },
      { cmd: "plan_pull", args: { id: "/r", mode: "ffOnly" } },
      { cmd: "plan_remember_pull", args: { id: "/r", rebase: true } },
      { cmd: "plan_push", args: { id: "/r", remote: null, forceWithLease: false } },
      { cmd: "plan_push", args: { id: "/r", remote: "upstream", forceWithLease: true } },
      {
        cmd: "plan_add_remote",
        args: { id: "/r", name: "up", url: "https://example.com/r.git" },
      },
      { cmd: "plan_remove_remote", args: { id: "/r", name: "up" } },
      { cmd: "plan_rebase_abort", args: { id: "/r" } },
    ]);
  });

  it("checkUrl resolves the check", async () => {
    const check: UrlCheck = { ok: false, reason: "leadingDash" };
    const calls = record(check);
    await expect(checkUrl("-x")).resolves.toEqual(check);
    expect(calls).toEqual([{ cmd: "check_url", args: { url: "-x" } }]);
  });

  it("clone and init plan without a repository and run detached", async () => {
    const calls = record(plan);
    await planClone("https://example.com/r.git", "/home/u/r");
    await planInit("/home/u/new");
    expect(calls).toEqual([
      { cmd: "plan_clone", args: { url: "https://example.com/r.git", dest: "/home/u/r" } },
      { cmd: "plan_init", args: { dir: "/home/u/new" } },
    ]);
    clearMocks();
    const result: DetachedResult = { repoPath: "/home/u/r" };
    const runs = record(result);
    await expect(runDetachedPlan(plan.planId)).resolves.toEqual(result);
    expect(runs).toEqual([{ cmd: "run_detached_plan", args: { planId: plan.planId } }]);
  });

  it("cancelPlan sends only the plan id", async () => {
    const calls = record();
    await cancelPlan(plan.planId);
    expect(calls).toEqual([{ cmd: "cancel_plan", args: { planId: plan.planId } }]);
  });
});

describe("conflict ipc wrappers", () => {
  afterEach(() => clearMocks());

  const plan: OpPlanView = {
    planId: "0123456789abcdef0123456789abcdef",
    commands: [{ args: ["rebase", "--continue"], stdinPreview: null }],
    risky: null,
  };

  it("getConflict and getOperationState resolve the read models", async () => {
    const file: ConflictFile = {
      path: "a.txt",
      kind: "bothModified",
      base: null,
      ours: { oid: "a".repeat(40), mode: 0o100644 },
      theirs: { oid: "b".repeat(40), mode: 0o100644 },
      worktreeOid: "c".repeat(40),
      text: { kind: "unavailable", reason: "noMarkers" },
      markerCount: 0,
    };
    let calls = record(file);
    await expect(getConflict("/r", "a.txt")).resolves.toEqual(file);
    expect(calls).toEqual([{ cmd: "get_conflict", args: { id: "/r", path: "a.txt" } }]);

    const state: OperationState = {
      operation: "merging",
      ours: { name: "main", summary: "base edit" },
      theirs: { name: "feat", summary: null },
      mergeMessage: "Merge branch 'feat'",
    };
    calls = record(state);
    await expect(getOperationState("/r")).resolves.toEqual(state);
    expect(calls).toEqual([{ cmd: "get_operation_state", args: { id: "/r" } }]);
  });

  it("resolution plans send camelCase parameters and resolve the plan view", async () => {
    const calls = record(plan);
    await expect(planTakeSide("/r", ["a.txt", "b.txt"], "theirs")).resolves.toEqual(plan);
    await planMarkResolved("/r", ["a.txt"]);
    await planResolveHunks("/r", "a.txt", ["ours", "both", "theirs"], "c".repeat(40));
    await planResolveText("/r", "a.txt", "merged\r\n", null);
    await planRebaseContinue("/r");
    expect(calls).toEqual([
      { cmd: "plan_take_side", args: { id: "/r", paths: ["a.txt", "b.txt"], side: "theirs" } },
      { cmd: "plan_mark_resolved", args: { id: "/r", paths: ["a.txt"] } },
      {
        cmd: "plan_resolve_hunks",
        args: {
          id: "/r",
          path: "a.txt",
          choices: ["ours", "both", "theirs"],
          expected: "c".repeat(40),
        },
      },
      {
        cmd: "plan_resolve_text",
        args: { id: "/r", path: "a.txt", text: "merged\r\n", expected: null },
      },
      { cmd: "plan_rebase_continue", args: { id: "/r" } },
    ]);
  });

  it("mergetool config and plan send the repo id and path", async () => {
    const config: MergetoolConfig = { tool: "opendiff", gui: true };
    let calls = record(config);
    await expect(getMergetoolConfig("/r")).resolves.toEqual(config);
    expect(calls).toEqual([{ cmd: "get_mergetool_config", args: { id: "/r" } }]);

    calls = record(plan);
    await expect(planMergetool("/r", "dir/a.txt", null)).resolves.toEqual(plan);
    expect(calls).toEqual([
      { cmd: "plan_mergetool", args: { id: "/r", path: "dir/a.txt", tool: null } },
    ]);
    calls = record(plan);
    await planMergetool("/r", "dir/a.txt", "meld");
    expect(calls).toEqual([
      { cmd: "plan_mergetool", args: { id: "/r", path: "dir/a.txt", tool: "meld" } },
    ]);
  });

  it("opens a file in the editor and reveals it", async () => {
    let calls = record(undefined);
    await openInEditor("/r", "a b.txt", "code --wait");
    expect(calls).toEqual([
      { cmd: "open_in_editor", args: { repoId: "/r", path: "a b.txt", command: "code --wait" } },
    ]);
    calls = record(undefined);
    await revealInFolder("/r", "a b.txt");
    expect(calls).toEqual([{ cmd: "reveal_in_folder", args: { repoId: "/r", path: "a b.txt" } }]);
  });
});
