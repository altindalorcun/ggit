import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import type { RepoChanged } from "./bindings/RepoChanged";
import { REPO_CHANGED_EVENT, onRepoChanged } from "./events";

describe("onRepoChanged", () => {
  afterEach(() => clearMocks());

  it("delivers repo-changed payloads until unlistened", async () => {
    mockIPC(() => undefined, { shouldMockEvents: true });
    const seen: RepoChanged[] = [];
    const unlisten = await onRepoChanged((e) => seen.push(e));
    const payload: RepoChanged = {
      repoId: "/r",
      generation: 2,
      graphGeneration: 2,
      refs: true,
      worktree: false,
      config: false,
    };
    await emit(REPO_CHANGED_EVENT, payload);
    unlisten();
    await emit(REPO_CHANGED_EVENT, { ...payload, generation: 3 });
    expect(REPO_CHANGED_EVENT).toBe("repo-changed");
    expect(seen).toEqual([payload]);
  });
});
