import { beforeEach, describe, expect, it, vi } from "vitest";

const setTheme = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTheme }) }));

import { applyTheme } from "./appearance";

describe("applyTheme", () => {
  beforeEach(() => {
    setTheme.mockReset();
    setTheme.mockResolvedValue(undefined);
    delete document.documentElement.dataset.theme;
  });

  it("sets data-theme and the window theme for light and dark", () => {
    applyTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(setTheme).toHaveBeenCalledWith("light");
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(setTheme).toHaveBeenLastCalledWith("dark");
  });

  it("removes data-theme and clears the window theme for system", () => {
    applyTheme("dark");
    applyTheme("system");
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(setTheme).toHaveBeenLastCalledWith(null);
  });

  it("keeps the data-theme change when setTheme throws or rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setTheme.mockImplementation(() => {
      throw new Error("unsupported");
    });
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    setTheme.mockImplementation(() => Promise.reject(new Error("nope")));
    applyTheme("light");
    await Promise.resolve();
    await Promise.resolve();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
