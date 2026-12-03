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

  it("states what a force push and a rebase abort lose", async () => {
    const i18n = await initI18n("en-US");
    const t = i18n.t.bind(i18n);
    const overwrite = (commits: number) =>
      describeConsequence(
        { kind: "overwriteRemote", remote: "origin", branch: "main", commits },
        t,
      );
    expect(overwrite(2)).toBe(
      "main on origin will be replaced with your branch. 2 commits on it are not in your branch and will be removed from the remote.",
    );
    expect(overwrite(1)).toBe(
      "main on origin will be replaced with your branch. 1 commit on it is not in your branch and will be removed from the remote.",
    );
    expect(overwrite(0)).toBe(
      "main on origin will be replaced with your branch. It has no commits you don't have, as of your last fetch.",
    );
    expect(overwrite(10_000)).toContain("10,000+ commits on it");
    expect(
      describeConsequence(
        { kind: "overwriteRemote", remote: "o\u202e", branch: "m", commits: 0 },
        t,
      ),
    ).not.toContain("\u202e");
    expect(describeConsequence({ kind: "abortRebase", changed: 2, conflicted: 1 }, t)).toBe(
      "Your branch returns to where it was before the rebase, and your changes in 2 files (1 still conflicted) will be reset.",
    );
    expect(describeConsequence({ kind: "abortRebase", changed: 1, conflicted: 0 }, t)).toBe(
      "Your branch returns to where it was before the rebase, and your changes in 1 file will be reset.",
    );
    expect(describeConsequence({ kind: "abortRebase", changed: 0, conflicted: 0 }, t)).toBe(
      "The rebase will be stopped and your branch returns to where it was. No files have changes to reset.",
    );
  });
});
