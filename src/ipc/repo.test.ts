import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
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

  it("refreshRepository resolves the new generation", async () => {
    const calls = record(4);
    await expect(refreshRepository("/r")).resolves.toBe(4);
    expect(calls).toEqual([{ cmd: "refresh_repository", args: { id: "/r" } }]);
  });

  it("findCommitRow resolves the index or null", async () => {
    const calls = record(3);
    await expect(findCommitRow("/r", "abc")).resolves.toBe(3);
    expect(calls).toEqual([{ cmd: "find_commit_row", args: { id: "/r", commitId: "abc" } }]);
    clearMocks();
    record(null);
    await expect(findCommitRow("/r", "zzz")).resolves.toBeNull();
  });
});
