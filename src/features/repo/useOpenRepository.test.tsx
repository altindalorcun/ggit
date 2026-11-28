import { renderHook } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTabs } from "../../app/store/tabs";
import { summaryFor } from "../../test/summary";
import { initI18n } from "../../i18n";
import { useRecentRepos } from "./recent";
import { restoreTabs } from "./restore";
import { useOpenRepository } from "./useOpenRepository";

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
        { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" },
        { id: "tab:/r/gone", repoId: "/r/gone", path: "/r/gone", name: "gone" },
        { id: "tab:/r/b", repoId: "/r/b", path: "/r/b", name: "b" },
        { id: "tab:/r/gone2", repoId: "/r/gone2", path: "/r/gone2", name: "gone2" },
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
        { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" },
        { id: "tab:/r/gone", repoId: "/r/gone", path: "/r/gone", name: "gone" },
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
      tabs: [{ id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" }],
      activeId: "tab:/r/a",
    });
    repo.openRepository.mockImplementation(async (p: string) => summaryFor(p));
    await restoreTabs();
    expect(toast).not.toHaveBeenCalled();
  });
});
