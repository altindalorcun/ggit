import { afterEach, describe, expect, it, vi } from "vitest";
import { isMac, isWindows } from "./platform";

describe("isMac", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is true for a macOS WebKit user agent", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    );
    expect(isMac()).toBe(true);
  });

  it("is false for Linux and Windows user agents", () => {
    const ua = vi.spyOn(navigator, "userAgent", "get");
    vi.spyOn(navigator, "platform", "get").mockReturnValue("");

    ua.mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)");
    expect(isMac()).toBe(false);

    ua.mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120.0");
    expect(isMac()).toBe(false);
  });
});

describe("isWindows", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is true for a Windows WebView2 user agent or platform", () => {
    const ua = vi.spyOn(navigator, "userAgent", "get");
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("");
    ua.mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120.0");
    expect(isWindows()).toBe(true);
    ua.mockReturnValue("");
    platform.mockReturnValue("Win32");
    expect(isWindows()).toBe(true);
  });

  it("is false for macOS and Linux", () => {
    const ua = vi.spyOn(navigator, "userAgent", "get");
    vi.spyOn(navigator, "platform", "get").mockReturnValue("");
    ua.mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15");
    expect(isWindows()).toBe(false);
    ua.mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)");
    expect(isWindows()).toBe(false);
  });
});
