import { describe, expect, it } from "vitest";
import { fold, match, MAX_RESULTS, rank } from "./match";

describe("fold", () => {
  it("folds case, diacritics and the Turkish dotless and dotted i", () => {
    expect(fold("Sırala")).toBe("sirala");
    expect(fold("İŞÇĞÖÜ")).toBe("iscgou");
    expect(fold("düzeltme-ş")).toBe("duzeltme-s");
    expect(fold("Café")).toBe("cafe");
  });
});

describe("match", () => {
  it.each([
    ["nb", "New Branch…"],
    ["nb", "New branch"],
    ["sırala", "Sırala"],
    ["sirala", "Sırala"],
    ["SIRALA", "sırala"],
    ["duzeltme", "düzeltme-ş"],
    ["dz-ş", "düzeltme-ş"],
    ["check", "Check Out Branch…"],
    ["ofe", "origin/feature"],
  ])("%j matches %j", (query, text) => {
    expect(match(query, text)).not.toBeNull();
  });

  it.each([
    ["istash", "Stash"],
    ["bw", "New Branch"],
    ["stashx", "Stash"],
    ["nbx", "New branch"],
  ])("%j does not match %j", (query, text) => {
    expect(match(query, text)).toBeNull();
  });

  it("matches everything with an empty query", () => {
    expect(match("", "Refresh")).toBe(0);
    expect(match("   ", "Refresh")).toBe(0);
  });

  it("ranks a word start above a mid-word match", () => {
    const wordStart = match("b", "New Branch");
    const midWord = match("b", "Rebase");
    expect(wordStart).not.toBeNull();
    expect(midWord).not.toBeNull();
    expect(wordStart ?? 0).toBeGreaterThan(midWord ?? 0);
    expect(match("st", "Stash Changes") ?? 0).toBeGreaterThan(match("st", "Pop Last") ?? 0);
  });

  it("ranks a contiguous run above a scattered one", () => {
    expect(match("ab", "xab") ?? 0).toBeGreaterThan(match("ab", "xaxb") ?? 0);
  });

  it("treats a camelCase hump as a word start", () => {
    expect(match("l", "commandLog") ?? 0).toBeGreaterThan(match("l", "commandlog") ?? 0);
  });
});

describe("rank", () => {
  const items = ["Pop Stash", "Stash Changes…", "Refresh", "Abort Merge"];

  it("sorts by score, then keeps the registry order", () => {
    expect(rank(items, "st", (s) => s)).toEqual(["Stash Changes…", "Pop Stash"]);
    expect(rank(items, "", (s) => s)).toEqual(items);
  });

  it("keeps at most 50 results", () => {
    const many = Array.from({ length: 80 }, (_, i) => `branch-${i}`);
    expect(MAX_RESULTS).toBe(50);
    expect(rank(many, "br", (s) => s)).toHaveLength(50);
    expect(rank(many, "", (s) => s).slice(0, 2)).toEqual(["branch-0", "branch-1"]);
  });
});
