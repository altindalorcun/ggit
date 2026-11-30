import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { CommitDetail } from "./bindings/CommitDetail";
import type { CommitRow } from "./bindings/CommitRow";
import type { DiffSide } from "./bindings/DiffSide";
import type { ExecResult } from "./bindings/ExecResult";
import type { FileDiff } from "./bindings/FileDiff";
import type { GraphPage } from "./bindings/GraphPage";
import type { OpPlanView } from "./bindings/OpPlanView";
import type { RefsSnapshot } from "./bindings/RefsSnapshot";
import type { RepoChanged } from "./bindings/RepoChanged";
import type { RepoSummary } from "./bindings/RepoSummary";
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

export function getGraphPage(id: string, start: number, count: number): Promise<GraphPage> {
  return invoke<GraphPage>("get_graph_page", { id, start, count });
}

export function getCommitDetail(id: string, commitId: string): Promise<CommitDetail> {
  return invoke<CommitDetail>("get_commit_detail", { id, commitId });
}

export function getFileDiff(id: string, commitId: string, path: string): Promise<FileDiff> {
  return invoke<FileDiff>("get_file_diff", { id, commitId, path });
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
 * Runs a plan from a `plan*` call, once. `repo-changed` follows only when git actually
 * ran, whether it succeeded or failed (e.g. `nothingToCommit`, `patchFailed`). Refusals
 * before git runs emit nothing: `planExpired` (unknown, used, older than five minutes,
 * its files changed since the preview, or HEAD moved under an amend), `gitUnavailable`, `hunkUnavailable` (the
 * file changed since the hunk was shown), `notARepository` (the repository is gone)
 * and `notOpen`.
 */
export function runPlan(id: string, planId: string): Promise<ExecResult> {
  return invoke<ExecResult>("run_plan", { id, planId });
}

/** Native folder picker; `null` when the user cancels. */
export async function pickDirectory(): Promise<string | null> {
  const picked = await open({ directory: true, multiple: false });
  return typeof picked === "string" ? picked : null;
}
