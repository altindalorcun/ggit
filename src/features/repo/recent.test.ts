import { summaryFor } from "../../test/summary";
import { beforeEach, describe, expect, it } from "vitest";
import { RECENT_STORAGE_KEY, useRecentRepos } from "./recent";

describe("useRecentRepos", () => {
  beforeEach(() => {
    localStorage.clear();
    useRecentRepos.setState({ items: [] });
  });

  it("adds most recent first and de-duplicates by path", () => {
    const { add } = useRecentRepos.getState();
    add(summaryFor("/r/a"));
    add(summaryFor("/r/b"));
    add(summaryFor("/r/a"));
    expect(useRecentRepos.getState().items.map((i) => i.path)).toEqual(["/r/a", "/r/b"]);
  });

  it("keeps at most 10 items", () => {
    for (let i = 0; i < 12; i++) useRecentRepos.getState().add(summaryFor(`/r/${i}`));
    const items = useRecentRepos.getState().items;
    expect(items).toHaveLength(10);
    expect(items[0].path).toBe("/r/11");
    expect(items[9].path).toBe("/r/2");
  });

  it("removes by path", () => {
    useRecentRepos.getState().add(summaryFor("/r/a"));
    useRecentRepos.getState().add(summaryFor("/r/b"));
    useRecentRepos.getState().remove("/r/a");
    expect(useRecentRepos.getState().items.map((i) => i.path)).toEqual(["/r/b"]);
  });

  it("drops invalid persisted entries on rehydrate", async () => {
    localStorage.setItem(
      RECENT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        state: {
          items: [
            { path: "/ok", name: "ok", openedAt: 1 },
            { path: 5, name: "bad", openedAt: 1 },
            null,
            "junk",
            { path: "/ok", name: "dup", openedAt: 2 },
            { path: "/no-time", name: "x" },
          ],
        },
      }),
    );
    await useRecentRepos.persist.rehydrate();
    expect(useRecentRepos.getState().items.map((i) => i.path)).toEqual(["/ok"]);
  });

  it("survives completely corrupt persisted data", async () => {
    localStorage.setItem(RECENT_STORAGE_KEY, "{not json");
    await useRecentRepos.persist.rehydrate();
    expect(useRecentRepos.getState().items).toEqual([]);
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify({ version: 1, state: { items: 7 } }));
    await useRecentRepos.persist.rehydrate();
    expect(useRecentRepos.getState().items).toEqual([]);
  });
});
