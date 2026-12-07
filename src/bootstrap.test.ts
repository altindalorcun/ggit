import { describe, expect, it, vi } from "vitest";
import { bootstrap } from "./bootstrap";

describe("bootstrap", () => {
  it("initializes i18n with the OS locale, then renders", async () => {
    const init = vi.fn().mockResolvedValue(undefined);
    const render = vi.fn();
    await bootstrap({ getLocale: async () => "tr-TR", init, render });
    expect(init).toHaveBeenCalledWith("tr-TR");
    expect(render).toHaveBeenCalledOnce();
  });

  it("still renders, in English, when i18n init rejects", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const init = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const render = vi.fn();
    await bootstrap({ getLocale: async () => "tr-TR", init, render });
    expect(init).toHaveBeenLastCalledWith(null, "en");
    expect(render).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("still renders when the English fallback also rejects", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const init = vi.fn().mockRejectedValue(new Error("boom"));
    const render = vi.fn();
    await bootstrap({ getLocale: async () => null, init, render });
    expect(render).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it("passes the saved language override to init and applies the theme before rendering", async () => {
    const order: string[] = [];
    const init = vi.fn().mockResolvedValue(undefined);
    const render = vi.fn(() => void order.push("render"));
    const applyTheme = vi.fn(() => void order.push("theme"));
    await bootstrap({
      getLocale: async () => "en-US",
      init,
      render,
      getSettings: () => ({ language: "tr", theme: "dark" }),
      applyTheme,
    });
    expect(init).toHaveBeenCalledWith("en-US", "tr");
    expect(applyTheme).toHaveBeenCalledWith("dark");
    expect(order).toEqual(["theme", "render"]);
  });
});
