import { beforeEach, describe, expect, it } from "vitest";
import { summaryFor } from "../../test/summary";
import { TABS_STORAGE_KEY, useTabs } from "./tabs";

describe("useTabs", () => {
  beforeEach(() => {
    useTabs.setState({ tabs: [], activeId: null, restoring: false });
  });

  it("opens a tab named after the last path segment and activates it", () => {
    const id = useTabs.getState().openTab(summaryFor("/a/b/repo"));
    const { tabs, activeId } = useTabs.getState();
    expect(tabs[0].name).toBe("repo");
    expect(tabs[0].path).toBe("/a/b/repo");
    expect(activeId).toBe(id);
  });

  it("activates an already-open path instead of duplicating it", () => {
    const first = useTabs.getState().openTab(summaryFor("/a/b/repo"));
    useTabs.getState().openTab(summaryFor("/c/other"));
    const again = useTabs.getState().openTab(summaryFor("/a/b/repo"));
    expect(useTabs.getState().tabs.filter((t) => t.path === "/a/b/repo")).toHaveLength(1);
    expect(again).toBe(first);
    expect(useTabs.getState().activeId).toBe(first);
  });

  it("opening the same path twice keeps one tab", () => {
    useTabs.getState().openTab(summaryFor("/a/b/repo"));
    useTabs.getState().openTab(summaryFor("/a/b/repo"));
    expect(useTabs.getState().tabs.length).toBe(1);
  });

  it("names tabs correctly for trailing slashes and Windows paths", () => {
    useTabs.getState().openTab(summaryFor("/a/b/repo/"));
    useTabs.getState().openTab(summaryFor("C:\\work\\win-repo"));
    expect(useTabs.getState().tabs.map((t) => t.name)).toEqual(["repo", "win-repo"]);
  });

  it("closing the active tab activates its right neighbor, else the left one", () => {
    const a = useTabs.getState().openTab(summaryFor("/r/a"));
    const b = useTabs.getState().openTab(summaryFor("/r/b"));
    const c = useTabs.getState().openTab(summaryFor("/r/c"));
    useTabs.getState().activate(b);
    useTabs.getState().closeTab(b);
    expect(useTabs.getState().activeId).toBe(c);
    useTabs.getState().closeTab(c);
    expect(useTabs.getState().activeId).toBe(a);
  });

  it("closing the last tab leaves no active tab", () => {
    const a = useTabs.getState().openTab(summaryFor("/r/a"));
    useTabs.getState().closeTab(a);
    expect(useTabs.getState().tabs).toEqual([]);
    expect(useTabs.getState().activeId).toBeNull();
  });

  it("closing an inactive tab keeps the active one", () => {
    const a = useTabs.getState().openTab(summaryFor("/r/a"));
    const b = useTabs.getState().openTab(summaryFor("/r/b"));
    useTabs.getState().closeTab(a);
    expect(useTabs.getState().activeId).toBe(b);
  });

  it("ignores activate for an unknown id", () => {
    const a = useTabs.getState().openTab(summaryFor("/r/a"));
    useTabs.getState().activate("nope");
    expect(useTabs.getState().activeId).toBe(a);
  });

  it("opening after a restore never duplicates an id", () => {
    useTabs.setState({
      tabs: [{ id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" }],
      activeId: "tab:/r/a",
    });
    const restored = useTabs.getState().openTab(summaryFor("/r/a"));
    const fresh = useTabs.getState().openTab(summaryFor("/r/b"));
    const ids = useTabs.getState().tabs.map((t) => t.id);
    expect(restored).toBe("tab:/r/a");
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(fresh);
  });

  it("stores the backend repoId on the tab", () => {
    useTabs.getState().openTab({ ...summaryFor("/r/a"), id: "backend-id" });
    expect(useTabs.getState().tabs[0].repoId).toBe("backend-id");
  });

  describe("persistence", () => {
    beforeEach(() => localStorage.clear());

    it("persists paths and the active tab, not the restoring flag", () => {
      useTabs.getState().openTab(summaryFor("/r/a"));
      useTabs.getState().openTab(summaryFor("/r/b"));
      const saved = JSON.parse(localStorage.getItem(TABS_STORAGE_KEY) ?? "null");
      expect(saved.state.tabs.map((t: { path: string }) => t.path)).toEqual(["/r/a", "/r/b"]);
      expect(saved.state.activeId).toBe("tab:/r/b");
      expect(saved.state).not.toHaveProperty("restoring");
    });

    it("rehydrates valid tabs and drops malformed entries", async () => {
      localStorage.setItem(
        TABS_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          state: {
            tabs: [
              { path: "/r/a", name: "a" },
              { path: 3 },
              null,
              "x",
              { path: "/r/a", name: "dup" },
              { name: "nopath" },
            ],
            activeId: "tab:/gone",
          },
        }),
      );
      await useTabs.persist.rehydrate();
      const { tabs, activeId } = useTabs.getState();
      expect(tabs.map((t) => t.path)).toEqual(["/r/a"]);
      expect(tabs[0].id).toBe("tab:/r/a");
      expect(activeId).toBe("tab:/r/a");
    });

    it("survives corrupt or unknown persisted data", async () => {
      localStorage.setItem(TABS_STORAGE_KEY, "{oops");
      await useTabs.persist.rehydrate();
      expect(useTabs.getState().tabs).toEqual([]);
      localStorage.setItem(
        TABS_STORAGE_KEY,
        JSON.stringify({ version: 99, state: { tabs: "nope", activeId: 4 } }),
      );
      await useTabs.persist.rehydrate();
      expect(useTabs.getState().tabs).toEqual([]);
      expect(useTabs.getState().activeId).toBeNull();
    });
  });
});
