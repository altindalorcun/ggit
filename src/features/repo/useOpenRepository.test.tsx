import { renderHook } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTabs } from "../../app/store/tabs";
import { summaryFor } from "../../test/summary";
import { initI18n } from "../../i18n";
import { useRecentRepos } from "./recent";
import { restoreTabs } from "./restore";
import { closeRepositoryTab, useOpenRepository } from "./useOpenRepository";

const repo = vi.hoisted(() => ({
  openRepository: vi.fn(),
  closeRepository: vi.fn(),
  pickDirectory: vi.fn(),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("../../ipc/repo", () => repo);
vi.mock("../../design/primitives", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  toast,
}));

describe("useOpenRepository", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    useTabs.setState({ tabs: [], activeId: null, restoring: false });
    useRecentRepos.setState({ items: [] });
  });

  it("does nothing when the picker is cancelled", async () => {
    repo.pickDirectory.mockResolvedValue(null);
    const { result } = renderHook(() => useOpenRepository());
    await result.current();
    expect(repo.openRepository).not.toHaveBeenCalled();
    expect(useTabs.getState().tabs).toEqual([]);
  });

  it("opens a tab and records a recent on success", async () => {
    repo.pickDirectory.mockResolvedValue("/w/proj");
    repo.openRepository.mockResolvedValue(summaryFor("/w/proj"));
    const { result } = renderHook(() => useOpenRepository());
    await result.current();
    expect(useTabs.getState().tabs.map((t) => t.path)).toEqual(["/w/proj"]);
    expect(useTabs.getState().tabs[0].repoId).toBe("/w/proj");
    expect(useRecentRepos.getState().items[0].path).toBe("/w/proj");
  });

  it("ignores a second open while the picker is already showing", async () => {
    let resolvePick!: (v: string | null) => void;
    repo.pickDirectory.mockImplementation(
      () => new Promise<string | null>((r) => (resolvePick = r)),
    );
    const { result } = renderHook(() => useOpenRepository());
    const first = result.current();
    const second = result.current();
    resolvePick(null);
    await Promise.all([first, second]);
    expect(repo.pickDirectory).toHaveBeenCalledTimes(1);
  });

  it("opens an explicit path without the picker", async () => {
    repo.openRepository.mockResolvedValue(summaryFor("/w/x"));
    const { result } = renderHook(() => useOpenRepository());
    await result.current("/w/x");
    expect(repo.pickDirectory).not.toHaveBeenCalled();
    expect(repo.openRepository).toHaveBeenCalledWith("/w/x");
  });

  it("toasts the backend message on failure and opens nothing", async () => {
    repo.openRepository.mockRejectedValue({ kind: "io", message: "disk exploded" });
    const { result } = renderHook(() => useOpenRepository());
    await result.current("/w/x");
    expect(toast).toHaveBeenCalledWith("Couldn't open the repository: disk exploded", {
      kind: "error",
    });
    expect(useTabs.getState().tabs).toEqual([]);
  });

  it("maps notARepository to a friendlier message", async () => {
    repo.openRepository.mockRejectedValue({ kind: "notARepository", message: "raw" });
    const { result } = renderHook(() => useOpenRepository());
    await result.current("/w/x");
    expect(toast).toHaveBeenCalledWith(
      "Couldn't open the repository: This folder isn't a Git repository",
      { kind: "error" },
    );
  });
});

describe("restoreTabs", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("drops missing repos, keeps the active tab, and toasts once", async () => {
    useTabs.setState({
      tabs: [
        { id: "tab:/r/a", repoId: null, path: "/r/a", name: "a" },
        { id: "tab:/r/gone", repoId: null, path: "/r/gone", name: "gone" },
        { id: "tab:/r/b", repoId: null, path: "/r/b", name: "b" },
        { id: "tab:/r/gone2", repoId: null, path: "/r/gone2", name: "gone2" },
      ],
      activeId: "tab:/r/b",
    });
    repo.openRepository.mockImplementation(async (p: string) => {
      if (p.includes("gone")) throw { kind: "notARepository", message: "nope" };
      return summaryFor(p);
    });
    await restoreTabs();
    const s = useTabs.getState();
    expect(s.tabs.map((t) => t.name)).toEqual(["a", "b"]);
    expect(s.activeId).toBe("tab:/r/b");
    expect(s.restoring).toBe(false);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toContain("gone, gone2");
  });

  it("falls back to a surviving tab when the active one is dropped; no toast if all ok", async () => {
    useTabs.setState({
      tabs: [
        { id: "tab:/r/a", repoId: null, path: "/r/a", name: "a" },
        { id: "tab:/r/gone", repoId: null, path: "/r/gone", name: "gone" },
      ],
      activeId: "tab:/r/gone",
    });
    repo.openRepository.mockImplementation(async (p: string) => {
      if (p.includes("gone")) throw new Error("x");
      return summaryFor(p);
    });
    await restoreTabs();
    expect(useTabs.getState().activeId).toBe("tab:/r/a");
  });

  it("does not toast when everything restores", async () => {
    useTabs.setState({
      tabs: [{ id: "tab:/r/a", repoId: null, path: "/r/a", name: "a" }],
      activeId: "tab:/r/a",
    });
    repo.openRepository.mockImplementation(async (p: string) => summaryFor(p));
    await restoreTabs();
    expect(toast).not.toHaveBeenCalled();
  });

  function persistedTab(path: string) {
    return { id: `tab:${path}`, repoId: null, path, name: path.split("/").pop() ?? path };
  }
  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it("fills in repoIds on restored tabs", async () => {
    useTabs.setState({ tabs: [persistedTab("/r/a")], activeId: "tab:/r/a" });
    repo.openRepository.mockImplementation(async (p: string) => ({
      ...summaryFor(p),
      id: "backend-a",
    }));
    await restoreTabs();
    expect(useTabs.getState().tabs[0].repoId).toBe("backend-a");
  });

  it("keeps a tab closed during restore closed and releases its new session", async () => {
    useTabs.setState({
      tabs: [persistedTab("/r/a"), persistedTab("/r/b")],
      activeId: "tab:/r/a",
    });
    const gate = deferred<void>();
    repo.openRepository.mockImplementation(async (p: string) => {
      await gate.promise;
      return summaryFor(p);
    });
    repo.closeRepository.mockResolvedValue(undefined);
    const done = restoreTabs();
    closeRepositoryTab("tab:/r/b");
    expect(repo.closeRepository).not.toHaveBeenCalled(); // no backend session yet: IPC skipped
    gate.resolve();
    await done;
    expect(useTabs.getState().tabs.map((t) => t.name)).toEqual(["a"]);
    expect(repo.closeRepository).toHaveBeenCalledTimes(1);
    expect(repo.closeRepository).toHaveBeenCalledWith("/r/b");
  });

  it("keeps the user's active tab and tabs opened during restore", async () => {
    useTabs.setState({
      tabs: [persistedTab("/r/a"), persistedTab("/r/b")],
      activeId: "tab:/r/a",
    });
    const gate = deferred<void>();
    repo.openRepository.mockImplementation(async (p: string) => {
      await gate.promise;
      return summaryFor(p);
    });
    const done = restoreTabs();
    useTabs.getState().activate("tab:/r/b");
    useTabs.getState().openTab(summaryFor("/r/new"));
    gate.resolve();
    await done;
    expect(useTabs.getState().tabs.map((t) => t.name)).toEqual(["a", "b", "new"]);
    expect(useTabs.getState().activeId).toBe("tab:/r/new");
  });

  it("keeps the user's explicit activation over the persisted active tab", async () => {
    useTabs.setState({
      tabs: [persistedTab("/r/a"), persistedTab("/r/b")],
      activeId: "tab:/r/a",
    });
    const gate = deferred<void>();
    repo.openRepository.mockImplementation(async (p: string) => {
      await gate.promise;
      return summaryFor(p);
    });
    const done = restoreTabs();
    useTabs.getState().activate("tab:/r/b");
    gate.resolve();
    await done;
    expect(useTabs.getState().activeId).toBe("tab:/r/b");
  });

  it("treats a folder that resolved to another repository as failed and releases it", async () => {
    // /r/a/sub lost its own .git; discovery walked up to /r/a.
    useTabs.setState({
      tabs: [persistedTab("/r/a/sub"), persistedTab("/r/b")],
      activeId: "tab:/r/a/sub",
    });
    repo.openRepository.mockImplementation(async (p: string) =>
      summaryFor(p === "/r/a/sub" ? "/r/a" : p),
    );
    repo.closeRepository.mockResolvedValue(undefined);
    await restoreTabs();
    expect(useTabs.getState().tabs.map((t) => t.id)).toEqual(["tab:/r/b"]);
    expect(useTabs.getState().activeId).toBe("tab:/r/b");
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toContain("sub");
    expect(repo.closeRepository).toHaveBeenCalledWith("/r/a");
  });

});
