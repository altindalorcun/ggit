import { describe, expect, it } from "vitest";
import { initI18n } from "../../i18n";
import { describeConsequence } from "./GitActionHost";

describe("describeConsequence", () => {
  it("states exactly what each branch, checkout, stash and merge risk loses", async () => {
    const i18n = await initI18n("en-US");
    const t = i18n.t.bind(i18n);
    expect(describeConsequence({ kind: "deleteBranch", name: "work", uniqueCommits: 3 }, t)).toBe(
      "3 commits on work are not on any other branch and will be lost.",
    );
    expect(describeConsequence({ kind: "deleteBranch", name: "old", uniqueCommits: 0 }, t)).toBe(
      "old is fully merged; no commits will be lost.",
    );
    expect(describeConsequence({ kind: "leaveCommits", count: 2, head: "abc1234" }, t)).toBe(
      "2 commits on the detached HEAD (abc1234) are not on any branch and will be left behind.",
    );
    expect(describeConsequence({ kind: "dropStash", index: 0, message: "wip", files: 4 }, t)).toBe(
      "The stash “wip” with 4 changed files will be deleted.",
    );
    // A count at the cap means "at least", as the sidebar badge says.
    expect(
      describeConsequence({ kind: "deleteBranch", name: "work", uniqueCommits: 10_000 }, t),
    ).toBe("10,000+ commits on work are not on any other branch and will be lost.");
    expect(describeConsequence({ kind: "leaveCommits", count: 10_000, head: "abc1234" }, t)).toBe(
      "10,000+ commits on the detached HEAD (abc1234) are not on any branch and will be left behind.",
    );
    expect(describeConsequence({ kind: "deleteBranch", name: "w", uniqueCommits: 1234 }, t)).toBe(
      "1,234 commits on w are not on any other branch and will be lost.",
    );
    // Every change since the merge started is reset, resolved files included.
    expect(describeConsequence({ kind: "abortMerge", changed: 5, conflicted: 2 }, t)).toBe(
      "Your changes in 5 files (2 still conflicted) will be reset to the state before the merge.",
    );
    expect(describeConsequence({ kind: "abortMerge", changed: 3, conflicted: 0 }, t)).toBe(
      "Your changes in 3 files will be reset to the state before the merge.",
    );
    expect(describeConsequence({ kind: "abortMerge", changed: 1, conflicted: 1 }, t)).toBe(
      "Your changes in 1 file (1 still conflicted) will be reset to the state before the merge.",
    );
    expect(describeConsequence({ kind: "abortMerge", changed: 0, conflicted: 0 }, t)).toBe(
      "The merge will be stopped. No files have changes to reset.",
    );
  });
});
