import { describe, expect, it } from "vitest";
import { avatarColorIndex, initials, reflowBody, splitHighlights, splitMessage } from "./format";

describe("splitHighlights", () => {
  it("returns the whole text when nothing is highlighted", () => {
    expect(splitHighlights("abc", [])).toEqual([{ text: "abc", mark: false }]);
  });

  it("slices by char (Unicode scalar) indices, not UTF-16 code units", () => {
    expect(
      splitHighlights("a🙂b😀c", [
        [1, 2],
        [3, 4],
      ]),
    ).toEqual([
      { text: "a", mark: false },
      { text: "🙂", mark: true },
      { text: "b", mark: false },
      { text: "😀", mark: true },
      { text: "c", mark: false },
    ]);
  });

  it("clamps out-of-range and drops empty or inverted ranges", () => {
    expect(
      splitHighlights("abc", [
        [2, 9],
        [1, 1],
        [3, 2],
      ]),
    ).toEqual([
      { text: "ab", mark: false },
      { text: "c", mark: true },
    ]);
  });
});

describe("initials", () => {
  it("takes the first letters of the first and last name", () => {
    expect(initials("Ada Lovelace")).toBe("AL");
    expect(initials("grace brewster murray hopper")).toBe("GH");
    expect(initials("Linus")).toBe("L");
    expect(initials("  ")).toBe("?");
    expect(initials("Örcün Altındal")).toBe("ÖA");
  });
});

describe("avatarColorIndex", () => {
  it("is deterministic, case-insensitive and within the lane palette", () => {
    const a = avatarColorIndex("ada@example.com");
    expect(avatarColorIndex(" ADA@example.com ")).toBe(a);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(8);
    const spread = new Set(
      Array.from({ length: 64 }, (_, i) => avatarColorIndex(`user${i}@example.com`)),
    );
    expect(spread.size).toBeGreaterThan(4);
  });
});

describe("splitMessage", () => {
  it("splits the summary from the body", () => {
    expect(splitMessage("Title\n\nBody line\nmore\n")).toEqual({
      summary: "Title",
      body: "Body line\nmore",
    });
    expect(splitMessage("Only a title\n")).toEqual({ summary: "Only a title", body: "" });
  });
});

describe("reflowBody", () => {
  it("joins hard-wrapped lines into paragraphs and list items", () => {
    const body = [
      "The canvas covers the viewport plus half a viewport each side,",
      "with the backing store capped.",
      "",
      "- drawGraph draws hollow nodes from a per-row merge flag taken from",
      "  commit.parents (>= 2).",
      "* Graph page queries use a 45 s gcTime.",
      "1. First step,",
      "   continued.",
    ].join("\n");
    expect(reflowBody(body)).toBe(
      [
        "The canvas covers the viewport plus half a viewport each side, with the backing store capped.",
        "",
        "- drawGraph draws hollow nodes from a per-row merge flag taken from commit.parents (>= 2).",
        "* Graph page queries use a 45 s gcTime.",
        "1. First step, continued.",
      ].join("\n"),
    );
  });

  it("keeps trailers and indented code on their own lines", () => {
    const body = [
      "Signed-off-by: Ada <ada@example.com>",
      "Co-Authored-By: Grace <grace@example.com>",
      "",
      "Example:",
      "    let x = 1;",
      "    let y = 2;",
    ].join("\n");
    expect(reflowBody(body)).toBe(body);
  });
});
