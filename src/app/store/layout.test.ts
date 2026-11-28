import { beforeEach, describe, expect, it } from "vitest";
import {
  LAYOUT_LIMITS,
  LAYOUT_STORAGE_KEY,
  MIN_CONTENT_HEIGHT,
  MIN_MAIN_WIDTH,
  fitToViewport,
  maxForViewport,
  useLayout,
} from "./layout";

function setWindow(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

describe("useLayout", () => {
  beforeEach(() => {
    localStorage.clear();
    useLayout.setState(useLayout.getInitialState());
    setWindow(2000, 1200);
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

  it("caps a region so main keeps its minimum width in a small window", () => {
    setWindow(960, 600);
    useLayout.getState().setSize("sidebar", 99999);
    const { sidebar, detail } = useLayout.getState();
    expect(960 - sidebar - detail).toBeGreaterThanOrEqual(MIN_MAIN_WIDTH);
  });

  it("re-clamps persisted sizes to the window on fitToWindow", () => {
    useLayout.setState({ sidebar: 420, detail: 640, commandLog: 560 });
    setWindow(960, 600);
    useLayout.getState().fitToWindow();
    const { sidebar, detail, commandLog } = useLayout.getState();
    expect(960 - sidebar - detail).toBeGreaterThanOrEqual(MIN_MAIN_WIDTH);
    expect(600 - commandLog).toBeGreaterThanOrEqual(MIN_CONTENT_HEIGHT);
  });
});

describe("fitToViewport", () => {
  const big = { sidebar: 420, detail: 640, commandLog: 560 };

  it("returns the same object when everything already fits", () => {
    const sizes = { sidebar: 240, detail: 360, commandLog: 220 };
    expect(fitToViewport(sizes, { width: 1600, height: 900 })).toBe(sizes);
  });

  it("shrinks detail before the sidebar", () => {
    const out = fitToViewport({ ...big, sidebar: 300 }, { width: 960, height: 800 });
    expect(out.sidebar).toBe(300);
    expect(out.detail).toBe(960 - MIN_MAIN_WIDTH - 300);
  });

  it("shrinks the sidebar once detail is at its minimum", () => {
    const out = fitToViewport(big, { width: 900, height: 800 });
    expect(out.detail).toBe(LAYOUT_LIMITS.detail.min);
    expect(out.sidebar).toBe(900 - MIN_MAIN_WIDTH - LAYOUT_LIMITS.detail.min);
  });

  it("keeps the content area above the log tall enough", () => {
    expect(fitToViewport(big, { width: 2000, height: 600 }).commandLog).toBe(
      600 - MIN_CONTENT_HEIGHT,
    );
  });

  it("never goes below a region's own minimum", () => {
    const out = fitToViewport(big, { width: 100, height: 100 });
    expect(out.sidebar).toBe(LAYOUT_LIMITS.sidebar.min);
    expect(out.detail).toBe(LAYOUT_LIMITS.detail.min);
    expect(out.commandLog).toBe(LAYOUT_LIMITS.commandLog.min);
  });

  it("maxForViewport accounts for the other side region", () => {
    const sizes = { sidebar: 300, detail: 400, commandLog: 200 };
    expect(maxForViewport("sidebar", sizes, { width: 1000, height: 800 })).toBe(240);
    expect(maxForViewport("commandLog", sizes, { width: 1000, height: 500 })).toBe(340);
  });
});
