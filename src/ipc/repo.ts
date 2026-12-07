import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { BranchDivergence } from "./bindings/BranchDivergence";
import type { CheckoutTargetDto } from "./bindings/CheckoutTargetDto";
import type { CommitDetail } from "./bindings/CommitDetail";
import type { CommitRow } from "./bindings/CommitRow";
import type { ConflictFile } from "./bindings/ConflictFile";
import type { DetachedResult } from "./bindings/DetachedResult";
import type { DiffSide } from "./bindings/DiffSide";
import type { ExecResult } from "./bindings/ExecResult";
import type { FileDiff } from "./bindings/FileDiff";
import type { GraphPage } from "./bindings/GraphPage";
import type { HunkChoice } from "./bindings/HunkChoice";
import type { GuiMergetool } from "./bindings/GuiMergetool";
import type { MergetoolConfig } from "./bindings/MergetoolConfig";
import type { PracticeFacts } from "./bindings/PracticeFacts";
import type { PracticeRepository } from "./bindings/PracticeRepository";
import type { OperationState } from "./bindings/OperationState";
import type { OpPlanView } from "./bindings/OpPlanView";
import type { PullMode } from "./bindings/PullMode";
import type { RefNameCheck } from "./bindings/RefNameCheck";
import type { RefsSnapshot } from "./bindings/RefsSnapshot";
import type { RepoChanged } from "./bindings/RepoChanged";
import type { RepoSummary } from "./bindings/RepoSummary";
import type { Side } from "./bindings/Side";
import type { UrlCheck } from "./bindings/UrlCheck";
import type { WorkingStatus } from "./bindings/WorkingStatus";

export function openRepository(path: string): Promise<RepoSummary> {
  return invoke<RepoSummary>("open_repository", { path });
}

export function closeRepository(id: string): Promise<void> {
  return invoke<void>("close_repository", { id });
}

export function getRefs(id: string): Promise<RefsSnapshot> {
  return invoke<RefsSnapshot>("get_refs", { id });
}

/** Ahead/behind of each local branch against its upstream; slow on far-apart branches. */
export function getBranchDivergence(id: string): Promise<BranchDivergence[]> {
  return invoke<BranchDivergence[]>("get_branch_divergence", { id });
}

export function getGraphPage(id: string, start: number, count: number): Promise<GraphPage> {
  return invoke<GraphPage>("get_graph_page", { id, start, count });
}

export function getCommitDetail(id: string, commitId: string): Promise<CommitDetail> {
  return invoke<CommitDetail>("get_commit_detail", { id, commitId });
}

export function getFileDiff(id: string, commitId: string, path: string): Promise<FileDiff> {
  return invoke<FileDiff>("get_file_diff", { id, commitId, path });
}

/** Commit detail of a stash, with the untracked files it saved listed as added. */
export function getStashDetail(id: string, stashId: string): Promise<CommitDetail> {
  return invoke<CommitDetail>("get_stash_detail", { id, stashId });
}

/** A file of `getStashDetail`, untracked ones included. */
export function getStashFileDiff(id: string, stashId: string, path: string): Promise<FileDiff> {
  return invoke<FileDiff>("get_stash_file_diff", { id, stashId, path });
}

/** Row of `commitId` in the graph (`row: null` when absent), tagged with its graph generation. */
export function findCommitRow(id: string, commitId: string): Promise<CommitRow> {
  return invoke<CommitRow>("find_commit_row", { id, commitId });
}

/** Full invalidation of the backend session; resolves to the emitted `repo-changed` payload. */
export function refreshRepository(id: string): Promise<RepoChanged> {
  return invoke<RepoChanged>("refresh_repository", { id });
}

/** Working-tree status (staged, unstaged, untracked, conflicted). */
export function getStatus(id: string): Promise<WorkingStatus> {
  return invoke<WorkingStatus>("get_status", { id });
}

/** Diff of one file's staged, unstaged or untracked changes. */
export function getWorktreeDiff(id: string, path: string, side: DiffSide): Promise<FileDiff> {
  return invoke<FileDiff>("get_worktree_diff", { id, path, side });
}

/*
 * Writes are two steps: a `plan*` call returns the exact git commands for the Command
 * Preview (and what a Risky Action loses); `runPlan` executes that plan, once, within
 * five minutes. The UI never sends git arguments.
 */

export function planStage(id: string, paths: string[]): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_stage", { id, paths });
}

export function planUnstage(id: string, paths: string[]): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_unstage", { id, paths });
}

/** Risky: the plan's `risky` lists the files reverted and deleted. */
export function planDiscard(id: string, paths: string[]): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_discard", { id, paths });
}

/**
 * Stages hunk `hunkIndex` of the `side` diff (`unstaged` or `untracked`).
 * `expectedHeader` is the `Hunk.header` on screen; a changed file fails with
 * `hunkUnavailable`.
 */
export function planStageHunk(
  id: string,
  path: string,
  side: DiffSide,
  hunkIndex: number,
  expectedHeader: string,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_stage_hunk", { id, path, side, hunkIndex, expectedHeader });
}

/** Unstages hunk `hunkIndex` of the staged diff; see `planStageHunk`. */
export function planUnstageHunk(
  id: string,
  path: string,
  hunkIndex: number,
  expectedHeader: string,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_unstage_hunk", { id, path, hunkIndex, expectedHeader });
}

/** Risky: discards hunk `hunkIndex` of the unstaged diff; see `planStageHunk`. */
export function planDiscardHunk(
  id: string,
  path: string,
  hunkIndex: number,
  expectedHeader: string,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_discard_hunk", { id, path, hunkIndex, expectedHeader });
}

export function planCommit(id: string, message: string, amend: boolean): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_commit", { id, message, amend });
}

/**
 * Plans `git branch <name> <start>` (`git switch -c` with `checkout`). `start` is a commit id
 * or a full ref name. Fails with `operationInProgress` while a merge or similar is unfinished.
 */
export function planCreateBranch(
  id: string,
  name: string,
  start: string,
  checkout: boolean,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_create_branch", { id, name, start, checkout });
}

/** Switches HEAD to a local branch, a remote branch or a commit. Risky when commits become unreachable. */
export function planCheckout(id: string, target: CheckoutTargetDto): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_checkout", { id, target });
}

export function planRenameBranch(id: string, old: string, newName: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_rename_branch", { id, old, new: newName });
}

/** Risky: the plan's `risky` says which commits only the branch holds. */
export function planDeleteBranch(id: string, name: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_delete_branch", { id, name });
}

/** Lightweight tag, or annotated with a non-blank `message`. `target` is a commit id or a full ref name. */
export function planCreateTag(
  id: string,
  name: string,
  target: string,
  message: string | null,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_create_tag", { id, name, target, message });
}

export function planDeleteTag(id: string, name: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_delete_tag", { id, name });
}

export function planStashPush(
  id: string,
  message: string | null,
  includeUntracked: boolean,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_stash_push", { id, message, includeUntracked });
}

/*
 * Stash plans name the stash by `index` and its commit id (`StashEntry.target`); if the
 * list shifted since the preview, `runPlan` fails with `planExpired` and touches nothing.
 */

export function planStashApply(id: string, index: number, expectedId: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_stash_apply", { id, index, expectedId });
}

export function planStashPop(id: string, index: number, expectedId: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_stash_pop", { id, index, expectedId });
}

/** Risky: the stash is lost. */
export function planStashDrop(id: string, index: number, expectedId: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_stash_drop", { id, index, expectedId });
}

/** Merges the branch `source` (a full ref name under `refs/heads/` or `refs/remotes/`) into HEAD. */
export function planMerge(id: string, source: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_merge", { id, source });
}

/** Risky: `git merge --abort`. `notMerging` when no merge is in progress. */
export function planMergeAbort(id: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_merge_abort", { id });
}

/**
 * Validates a branch or tag name and reports whether one exists. A cheap read: the UI calls
 * it (debounced) on every keystroke. `reason` is a stable code such as `leadingDash`.
 */
export function checkRefName(
  id: string,
  kind: "branch" | "tag",
  name: string,
): Promise<RefNameCheck> {
  return invoke<RefNameCheck>("check_ref_name", { id, kind, name });
}

/**
 * Runs a plan from a `plan*` call, once. `repo-changed` follows only when git actually
 * ran, whether it succeeded or failed (e.g. `nothingToCommit`, `patchFailed`). Refusals
 * before git runs emit nothing: `planExpired` (unknown, used, older than five minutes,
 * its files changed since the preview, HEAD or a ref the plan names moved, a stash shifted, or the merge ended), `gitUnavailable`, `hunkUnavailable` (the
 * file changed since the hunk was shown), `conflictChanged` / `notConflicted` (a conflicted
 * file changed, or was resolved elsewhere, since the preview), `notARepository` (the repository is gone)
 * and `notOpen`. Any refusal (`busy` included) consumes the plan id: plan again for the
 * next attempt.
 */
export function runPlan(id: string, planId: string): Promise<ExecResult> {
  return invoke<ExecResult>("run_plan", { id, planId });
}

/*
 * Network operations. `runPlan` runs them streamed: `op-progress` events report progress
 * (`onOpProgress`), `cancelPlan(planId)` stops one, and the run then rejects with
 * `cancelled`. A second network operation on the same repository while one runs rejects
 * with `busy`. Credential prompts arrive as `askpass-prompt` events. The mergetool
 * (`planMergetool`) runs streamed the same way, without credential prompts.
 */

/** `git fetch --all`. `noRemote` when the repository has none. */
export function planFetchAll(id: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_fetch_all", { id });
}

/** Pulls HEAD's branch from its upstream; `noUpstream` without one. */
export function planPull(id: string, mode: PullMode): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_pull", { id, mode });
}

/** Remembers merge (`rebase: false`) or rebase as this repository's `pull.rebase`. */
export function planRememberPull(id: string, rebase: boolean): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_remember_pull", { id, rebase });
}

/**
 * Pushes HEAD's branch to `remote` (`null`: its upstream's remote, else the only remote).
 * Risky with `forceWithLease`: the plan's `risky` says how many remote commits are
 * overwritten, and the run fails with `planExpired` once the remote-tracking ref moved.
 */
export function planPush(
  id: string,
  remote: string | null,
  forceWithLease: boolean,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_push", { id, remote, forceWithLease });
}

export function planAddRemote(id: string, name: string, url: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_add_remote", { id, name, url });
}

export function planRemoveRemote(id: string, name: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_remove_remote", { id, name });
}

/** Risky: `git rebase --abort`. `notRebasing` when no rebase is in progress. */
export function planRebaseAbort(id: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_rebase_abort", { id });
}

/*
 * Conflicts. The UI sends paths, a side, per-conflict choices or result text, and the
 * `worktreeOid` it was shown; the backend rebuilds each plan before it runs. A file that
 * changed since it was read fails with `conflictChanged`, one resolved elsewhere with
 * `notConflicted`; a submodule, or a file without a text view for a text plan, with
 * `conflictUnsupported`; a path outside the repository with `invalidPath`.
 */

/** One conflicted file: its stages, kind, working-tree blob id (`worktreeOid`) and text. */
export function getConflict(id: string, path: string): Promise<ConflictFile> {
  return invoke<ConflictFile>("get_conflict", { id, path });
}

/** The operation that stopped on conflicts (merge, rebase, ...) and its two sides. */
export function getOperationState(id: string): Promise<OperationState> {
  return invoke<OperationState>("get_operation_state", { id });
}

/** Resolves each path to one whole side (git's `--ours` / `--theirs`). */
export function planTakeSide(id: string, paths: string[], side: Side): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_take_side", { id, paths, side });
}

/** Marks each path resolved as its working-tree file is now. */
export function planMarkResolved(id: string, paths: string[]): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_mark_resolved", { id, paths });
}

/**
 * Resolves `path` with one choice per conflict region, in file order. `expected` is the
 * `ConflictFile.worktreeOid` on screen (`null`: the file was absent).
 */
export function planResolveHunks(
  id: string,
  path: string,
  choices: HunkChoice[],
  expected: string | null,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_resolve_hunks", { id, path, choices, expected });
}

/** Resolves `path` to `text` (a CRLF file keeps CRLF); `expected` as for `planResolveHunks`. */
export function planResolveText(
  id: string,
  path: string,
  text: string,
  expected: string | null,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_resolve_text", { id, path, text, expected });
}

/**
 * `git rebase --continue`. `conflictsRemain` while a path is conflicted, `unstagedChanges`
 * while a tracked file has unstaged changes, `notRebasing` without a rebase; `runPlan`
 * fails with `planExpired` once HEAD moved since the preview.
 */
export function planRebaseContinue(id: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_rebase_continue", { id });
}

/**
 * The external mergetool git would start: `merge.guitool` (`gui: true`), else `merge.tool`;
 * `tool: null` when neither is set.
 */
export function getMergetoolConfig(id: string): Promise<MergetoolConfig> {
  return invoke<MergetoolConfig>("get_mergetool_config", { id });
}

/**
 * Opens the conflicted `path` in the external mergetool (`git mergetool --no-prompt`).
 * `runPlan` runs it streamed like a network operation: it waits for the tool, holds other
 * writes until the tool exits, and `cancelPlan(planId)` kills the tool. Refused with
 * `tool`: the one picked in Settings (`null`: git's configured one). Refused with
 * `mergetoolUnavailable` (no tool configured or picked, or one that needs a terminal) or
 * `conflictUnsupported` (a delete/modify conflict, a symlink or a submodule); the run fails
 * with `mergetoolFailed` when the tool exits without resolving the file.
 */
export function planMergetool(
  id: string,
  path: string,
  tool: GuiMergetool | null,
): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_mergetool", { id, path, tool });
}

/**
 * Opens the working-tree file `path` (repo-relative) with the editor `command` (split into
 * words by the backend, no shell; the file is the last argument), or with the system's
 * default app when `command` is blank. Returns once the editor started. Rejects with
 * `editorFailed` (not found, not startable), `invalidEditorCommand` (unclosed quote) or
 * `invalidPath`.
 */
export function openInEditor(repoId: string, path: string, command: string): Promise<void> {
  return invoke<void>("open_in_editor", { repoId, path, command });
}

/** Shows the working-tree file `path` (repo-relative) in Finder, Files or Explorer. */
export function revealInFolder(repoId: string, path: string): Promise<void> {
  return invoke<void>("reveal_in_folder", { repoId, path });
}

/**
 * Whether `url` may be used as a remote or clone URL. `reason` is a stable code
 * (`empty`, `leadingDash`, `extTransport`, `controlCharacter`); it never repeats the URL.
 */
export function checkUrl(url: string): Promise<UrlCheck> {
  return invoke<UrlCheck>("check_url", { url });
}

/*
 * Clone and init belong to no open repository: their plans run with `runDetachedPlan`,
 * which resolves to the new repository's path (open it as a Repository Tab; `null` for
 * a plan that makes none, such as `planSetIdentity`). A cancelled
 * or failed clone removes the folder only if the clone created it.
 */

/** `git clone` of `url` into `dest`, an absolute path that is absent or an empty folder. */
export function planClone(url: string, dest: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_clone", { url, dest });
}

/** `git init` of `dir`, an absolute path; `alreadyRepository` if it is one. */
export function planInit(dir: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_init", { dir });
}

export function runDetachedPlan(planId: string): Promise<DetachedResult> {
  return invoke<DetachedResult>("run_detached_plan", { planId });
}

/**
 * Stops a running streamed operation (a network one, repository-bound or a clone, or the
 * mergetool) and returns at once.
 */
export function cancelPlan(planId: string): Promise<void> {
  return invoke<void>("cancel_plan", { planId });
}

/** Native folder picker; `null` when the user cancels. */
export async function pickDirectory(): Promise<string | null> {
  const picked = await open({ directory: true, multiple: false });
  return typeof picked === "string" ? picked : null;
}

/*
 * The Tutorial's Practice Repository, kept under the app data folder. Create makes the
 * folder, `hello.txt` and a bare remote; remove only ever deletes a practice folder
 * (a missing one is fine). Facts never throw for a folder that is gone: `exists` is false.
 */

export function createPracticeRepository(): Promise<PracticeRepository> {
  return invoke<PracticeRepository>("create_practice_repository");
}

export function removePracticeRepository(id: string): Promise<void> {
  return invoke<void>("remove_practice_repository", { id });
}

/** `base` and `feature` are branch short names; invalid or missing ones read as absent. */
export function getPracticeFacts(
  id: string,
  base: string | null,
  feature: string | null,
): Promise<PracticeFacts> {
  return invoke<PracticeFacts>("get_practice_facts", { id, base, feature });
}
