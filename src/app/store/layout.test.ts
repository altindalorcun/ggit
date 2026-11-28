import { beforeEach, describe, expect, it } from "vitest";
import { LAYOUT_LIMITS, LAYOUT_STORAGE_KEY, useLayout } from "./layout";

describe("useLayout", () => {
  beforeEach(() => {
    localStorage.clear();
    useLayout.setState(useLayout.getInitialState());
  });

  it("uses a namespaced, versioned storage key", () => {
    expect(LAYOUT_STORAGE_KEY).toBe("ggit.layout.v1");
  });

  it("persists sizes to localStorage", () => {
    useLayout.getState().setSize("sidebar", 300);
    const saved = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY) ?? "{}");
    expect(saved.state.sidebar).toBe(300);
  });

  it("clamps sizes to their limits", () => {
    useLayout.getState().setSize("detail", 10);
    expect(useLayout.getState().detail).toBe(LAYOUT_LIMITS.detail.min);
    useLayout.getState().setSize("detail", 99999);
    expect(useLayout.getState().detail).toBe(LAYOUT_LIMITS.detail.max);
  });
});
