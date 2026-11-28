import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { CommitDetail } from "./bindings/CommitDetail";
import type { FileDiff } from "./bindings/FileDiff";
import type { GraphPage } from "./bindings/GraphPage";
import type { RefsSnapshot } from "./bindings/RefsSnapshot";
import type { RepoSummary } from "./bindings/RepoSummary";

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

export function findCommitRow(id: string, commitId: string): Promise<number | null> {
  return invoke<number | null>("find_commit_row", { id, commitId });
}

/** Full invalidation of the backend session; resolves to the new generation. */
export function refreshRepository(id: string): Promise<number> {
  return invoke<number>("refresh_repository", { id });
}

/** Native folder picker; `null` when the user cancels. */
export async function pickDirectory(): Promise<string | null> {
  const picked = await open({ directory: true, multiple: false });
  return typeof picked === "string" ? picked : null;
}
