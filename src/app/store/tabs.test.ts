import { beforeEach, describe, expect, it } from "vitest";
import { summaryFor } from "../../test/summary";
import { NEW_TAB_ID, TABS_STORAGE_KEY, useTabs } from "./tabs";

describe("useTabs", () => {
  beforeEach(() => {
    useTabs.setState({ tabs: [], activeId: null, restoring: false, newTab: null });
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
      tabs: [{ id: "tab:/r/a", repoId: null, path: "/r/a", name: "a" }],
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

  describe("New Tab", () => {
    const ids = () => useTabs.getState().tabs.map((t) => t.id);

    it("opens one New Tab after the open tabs and activates it; again just activates it", () => {
      const a = useTabs.getState().openTab(summaryFor("/r/a"));
      useTabs.getState().openNewTab();
      expect(useTabs.getState().activeId).toBe(NEW_TAB_ID);
      expect(useTabs.getState().newTab).toEqual({ index: 1, returnTo: a });
      useTabs.getState().activate(a);
      useTabs.getState().openNewTab();
      expect(useTabs.getState().activeId).toBe(NEW_TAB_ID);
      expect(useTabs.getState().newTab).toEqual({ index: 1, returnTo: a });
      expect(ids()).toEqual([a]);
    });

    it("does nothing with no Repository Tab open: the Welcome Screen is already shown", () => {
      useTabs.getState().openNewTab();
      expect(useTabs.getState().newTab).toBeNull();
      expect(useTabs.getState().activeId).toBeNull();
    });

    it("closing it activates the tab that was active before", () => {
      const a = useTabs.getState().openTab(summaryFor("/r/a"));
      useTabs.getState().openTab(summaryFor("/r/b"));
      useTabs.getState().activate(a);
      useTabs.getState().openNewTab();
      useTabs.getState().closeNewTab();
      expect(useTabs.getState().newTab).toBeNull();
      expect(useTabs.getState().activeId).toBe(a);
    });

    it("closing it falls back to its left neighbour when the previous tab is gone", () => {
      const a = useTabs.getState().openTab(summaryFor("/r/a"));
      const b = useTabs.getState().openTab(summaryFor("/r/b"));
      useTabs.getState().openNewTab();
      useTabs.getState().closeTab(b);
      expect(useTabs.getState().newTab?.index).toBe(1);
      useTabs.getState().closeNewTab();
      expect(useTabs.getState().activeId).toBe(a);
    });

    it("is replaced, in place, by the repository opened from it", () => {
      const a = useTabs.getState().openTab(summaryFor("/r/a"));
      const b = useTabs.getState().openTab(summaryFor("/r/b"));
      useTabs.getState().openNewTab();
      // Moved between a and b.
      useTabs.setState({ newTab: { index: 1, returnTo: b } });
      const c = useTabs.getState().openTab(summaryFor("/r/c"), { replaceNewTab: true });
      expect(ids()).toEqual([a, c, b]);
      expect(useTabs.getState().activeId).toBe(c);
      expect(useTabs.getState().newTab).toBeNull();
    });

    it("opening an already-open repository from it focuses that tab and drops the New Tab", () => {
      const a = useTabs.getState().openTab(summaryFor("/r/a"));
      const b = useTabs.getState().openTab(summaryFor("/r/b"));
      useTabs.getState().openNewTab();
      const again = useTabs.getState().openTab(summaryFor("/r/a"), { replaceNewTab: true });
      expect(again).toBe(a);
      expect(ids()).toEqual([a, b]);
      expect(useTabs.getState().activeId).toBe(a);
      expect(useTabs.getState().newTab).toBeNull();
    });

    it("an open not started from it leaves the New Tab in place", () => {
      const a = useTabs.getState().openTab(summaryFor("/r/a"));
      useTabs.getState().openNewTab();
      const b = useTabs.getState().openTab(summaryFor("/r/b"));
      expect(ids()).toEqual([a, b]);
      expect(useTabs.getState().newTab).toEqual({ index: 1, returnTo: a });
      expect(useTabs.getState().activeId).toBe(b);
    });

    it("goes away with the last Repository Tab", () => {
      const a = useTabs.getState().openTab(summaryFor("/r/a"));
      useTabs.getState().openNewTab();
      useTabs.getState().closeTab(a);
      expect(useTabs.getState().newTab).toBeNull();
      expect(useTabs.getState().activeId).toBeNull();
    });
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

    it("never persists the New Tab, and restores the tab that was active before it", async () => {
      const a = useTabs.getState().openTab(summaryFor("/r/a"));
      useTabs.getState().openTab(summaryFor("/r/b"));
      useTabs.getState().activate(a);
      useTabs.getState().openNewTab();
      const saved = JSON.parse(localStorage.getItem(TABS_STORAGE_KEY) ?? "null");
      expect(saved.state).not.toHaveProperty("newTab");
      expect(saved.state.activeId).toBe(a);
      await useTabs.persist.rehydrate();
      expect(useTabs.getState().newTab).toBeNull();
      expect(useTabs.getState().activeId).toBe(a);
      expect(useTabs.getState().tabs.map((t) => t.path)).toEqual(["/r/a", "/r/b"]);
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
