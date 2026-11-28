import { describe, expect, it } from "vitest";
import { formatAbsoluteDate, formatDate } from "./formatDate";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const secondsAgo = (s: number) => NOW / 1000 - s;
const HOUR = 3600;
const DAY = 24 * HOUR;

describe("formatDate", () => {
  it("returns Turkish relative strings in tr", () => {
    expect(formatDate(secondsAgo(3 * DAY), "tr", NOW)).toBe("3 gün önce");
    expect(formatDate(secondsAgo(2 * HOUR), "tr", NOW)).toBe("2 saat önce");
    expect(formatDate(secondsAgo(5 * 60), "tr", NOW)).toBe("5 dakika önce");
    expect(formatDate(secondsAgo(DAY), "tr", NOW)).toBe("dün");
    expect(formatDate(secondsAgo(10), "tr", NOW)).toBe("şimdi");
  });

  it("returns English relative strings in en", () => {
    expect(formatDate(secondsAgo(3 * DAY), "en", NOW)).toBe("3 days ago");
    expect(formatDate(secondsAgo(2 * 7 * DAY), "en", NOW)).toBe("2 weeks ago");
    expect(formatDate(secondsAgo(65 * DAY), "en", NOW)).toBe("2 months ago");
    expect(formatDate(secondsAgo(800 * DAY), "en", NOW)).toBe("2 years ago");
  });

  it("treats commits from the future (clock skew) as now", () => {
    expect(formatDate(secondsAgo(-500), "en", NOW)).toBe("now");
  });

  it("formats the absolute date and time in the given language", () => {
    const abs = formatAbsoluteDate(secondsAgo(0), "tr");
    expect(abs).toContain("2026");
    expect(abs).toContain("Kas");
  });
});
