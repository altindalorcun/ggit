import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import type { AskpassPrompt } from "./bindings/AskpassPrompt";
import type { OpProgress } from "./bindings/OpProgress";
import type { RepoChanged } from "./bindings/RepoChanged";
import type { RepoWatchFailed } from "./bindings/RepoWatchFailed";
import {
  ASKPASS_PROMPT_EVENT,
  OP_PROGRESS_EVENT,
  REPO_CHANGED_EVENT,
  REPO_WATCH_FAILED_EVENT,
  onAskpassPrompt,
  onOpProgress,
  onRepoChanged,
  onRepoWatchFailed,
} from "./events";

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

describe("onRepoWatchFailed", () => {
  afterEach(() => clearMocks());

  it("delivers repo-watch-failed payloads until unlistened", async () => {
    mockIPC(() => undefined, { shouldMockEvents: true });
    const seen: RepoWatchFailed[] = [];
    const unlisten = await onRepoWatchFailed((e) => seen.push(e));
    const payload: RepoWatchFailed = { repoId: "/r", message: "inotify watch limit reached" };
    await emit(REPO_WATCH_FAILED_EVENT, payload);
    unlisten();
    await emit(REPO_WATCH_FAILED_EVENT, { ...payload, message: "again" });
    expect(REPO_WATCH_FAILED_EVENT).toBe("repo-watch-failed");
    expect(seen).toEqual([payload]);
  });
});

describe("onAskpassPrompt", () => {
  afterEach(() => clearMocks());

  it("delivers askpass-prompt payloads until unlistened", async () => {
    mockIPC(() => undefined, { shouldMockEvents: true });
    const seen: AskpassPrompt[] = [];
    const unlisten = await onAskpassPrompt((e) => seen.push(e));
    const payload: AskpassPrompt = {
      requestId: "r1",
      opId: "plan-1",
      repoId: "/r",
      kind: "secret",
      prompt: "Password for 'https://x@host': ",
    };
    await emit(ASKPASS_PROMPT_EVENT, payload);
    unlisten();
    await emit(ASKPASS_PROMPT_EVENT, { ...payload, requestId: "r2" });
    expect(ASKPASS_PROMPT_EVENT).toBe("askpass-prompt");
    expect(seen).toEqual([payload]);
  });
});

describe("onOpProgress", () => {
  afterEach(() => clearMocks());

  it("delivers op-progress payloads until unlistened", async () => {
    mockIPC(() => undefined, { shouldMockEvents: true });
    const seen: OpProgress[] = [];
    const unlisten = await onOpProgress((e) => seen.push(e));
    const payload: OpProgress = {
      planId: "plan-1",
      repoId: null,
      progress: { phase: "Receiving objects", percent: 45, text: "Receiving objects:  45% (9/20)" },
    };
    await emit(OP_PROGRESS_EVENT, payload);
    unlisten();
    await emit(OP_PROGRESS_EVENT, { ...payload, planId: "plan-2" });
    expect(OP_PROGRESS_EVENT).toBe("op-progress");
    expect(seen).toEqual([payload]);
  });
});
