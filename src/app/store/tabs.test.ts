import { beforeEach, describe, expect, it } from "vitest";
import { useTabs } from "./tabs";

describe("useTabs", () => {
  beforeEach(() => {
    useTabs.setState({ tabs: [], activeId: null });
  });

  it("opens a tab named after the last path segment and activates it", () => {
    const id = useTabs.getState().openTab("/a/b/repo");
    const { tabs, activeId } = useTabs.getState();
    expect(tabs[0].name).toBe("repo");
    expect(tabs[0].path).toBe("/a/b/repo");
    expect(activeId).toBe(id);
  });

  it("activates an already-open path instead of duplicating it", () => {
    const first = useTabs.getState().openTab("/a/b/repo");
    useTabs.getState().openTab("/c/other");
    const again = useTabs.getState().openTab("/a/b/repo");
    expect(useTabs.getState().tabs.filter((t) => t.path === "/a/b/repo")).toHaveLength(1);
    expect(again).toBe(first);
    expect(useTabs.getState().activeId).toBe(first);
  });

  it("opening the same path twice keeps one tab", () => {
    useTabs.getState().openTab("/a/b/repo");
    useTabs.getState().openTab("/a/b/repo");
    expect(useTabs.getState().tabs.length).toBe(1);
  });

  it("names tabs correctly for trailing slashes and Windows paths", () => {
    useTabs.getState().openTab("/a/b/repo/");
    useTabs.getState().openTab("C:\\work\\win-repo");
    expect(useTabs.getState().tabs.map((t) => t.name)).toEqual(["repo", "win-repo"]);
  });

  it("closing the active tab activates its right neighbor, else the left one", () => {
    const a = useTabs.getState().openTab("/r/a");
    const b = useTabs.getState().openTab("/r/b");
    const c = useTabs.getState().openTab("/r/c");
    useTabs.getState().activate(b);
    useTabs.getState().closeTab(b);
    expect(useTabs.getState().activeId).toBe(c);
    useTabs.getState().closeTab(c);
    expect(useTabs.getState().activeId).toBe(a);
  });

  it("closing the last tab leaves no active tab", () => {
    const a = useTabs.getState().openTab("/r/a");
    useTabs.getState().closeTab(a);
    expect(useTabs.getState().tabs).toEqual([]);
    expect(useTabs.getState().activeId).toBeNull();
  });

  it("closing an inactive tab keeps the active one", () => {
    const a = useTabs.getState().openTab("/r/a");
    const b = useTabs.getState().openTab("/r/b");
    useTabs.getState().closeTab(a);
    expect(useTabs.getState().activeId).toBe(b);
  });

  it("ignores activate for an unknown id", () => {
    const a = useTabs.getState().openTab("/r/a");
    useTabs.getState().activate("nope");
    expect(useTabs.getState().activeId).toBe(a);
  });

  it("opening after a restore never duplicates an id", () => {
    useTabs.setState({
      tabs: [{ id: "tab:/r/a", path: "/r/a", name: "a" }],
      activeId: "tab:/r/a",
    });
    const restored = useTabs.getState().openTab("/r/a");
    const fresh = useTabs.getState().openTab("/r/b");
    const ids = useTabs.getState().tabs.map((t) => t.id);
    expect(restored).toBe("tab:/r/a");
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(fresh);
  });
});
