import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import type { CommitRow } from "./bindings/CommitRow";
import type { RepoChanged } from "./bindings/RepoChanged";
import {
  closeRepository,
  findCommitRow,
  getCommitDetail,
  getFileDiff,
  getGraphPage,
  getRefs,
  openRepository,
  refreshRepository,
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
