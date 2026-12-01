import { describe, expect, it } from "vitest";
import { SHORTCUTS } from "./shortcuts";

describe("SHORTCUTS", () => {
  it("binds each key combination once", () => {
    const keys = Object.values(SHORTCUTS);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("holds the Phase 3 bindings", () => {
    expect(SHORTCUTS).toEqual({
      commandPalette: "Mod+K",
      toggleCommandLog: "Mod+J",
      newBranch: "Mod+Shift+N",
      stash: "Mod+Shift+S",
      popStash: "Mod+Shift+P",
    });
  });
});
