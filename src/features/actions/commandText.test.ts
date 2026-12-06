import { describe, expect, it } from "vitest";
import { describeCommand, escapeHidden } from "./commandText";

describe("escapeHidden", () => {
  it("spells out control, invisible and bidi characters and keeps the rest", () => {
    expect(escapeHidden("a‮b.txt")).toBe("a\\u202eb.txt");
    expect(escapeHidden("x\ny\tz\x1b")).toBe("x\\ny\\tz\\x1b");
    expect(escapeHidden("düzeltme-ş/a b")).toBe("düzeltme-ş/a b");
  });
});

describe("describeCommand", () => {
  it("names the git command of each Phase 3 Action", () => {
    expect(describeCommand("checkout")).toBe("git switch <branch>");
    expect(describeCommand("deleteBranch")).toBe("git branch -D <branch>");
    expect(describeCommand("stashPop")).toBe("git stash pop stash@{<n>}");
    expect(describeCommand("merge")).toBe("git merge --no-edit <branch>");
    expect(describeCommand("mergeAbort")).toBe("git merge --abort");
  });
});

describe("describeCommand for conflicts", () => {
  it("spells out every command of a multi-command write, one per line", () => {
    expect(describeCommand("takeOurs")).toBe("git checkout --ours -- <file>\ngit add -A -- <file>");
    expect(describeCommand("takeTheirs")).toBe(
      "git checkout --theirs -- <file>\ngit add -A -- <file>",
    );
    expect(describeCommand("resolveConflict")).toBe("git apply -\ngit add -A -- <file>");
    expect(describeCommand("markResolved")).toBe("git add -A -- <file>");
    expect(describeCommand("rebaseContinue")).toBe("git rebase --continue");
    expect(describeCommand("mergetool")).toBe("git mergetool --no-prompt -- <file>");
  });
});
