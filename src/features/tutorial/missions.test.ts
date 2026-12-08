import { describe, expect, it } from "vitest";
import type { PracticeFacts } from "../../ipc/bindings/PracticeFacts";
import type { PracticeRepository } from "../../ipc/bindings/PracticeRepository";
import { checkMission, MISSIONS, terminalEquivalent, type TutorialContext } from "./missions";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);

function facts(over: Partial<PracticeFacts> = {}): PracticeFacts {
  return {
    exists: true,
    isRepository: true,
    seedChanged: false,
    seedStaged: false,
    head: { branch: "main", oid: null, parents: [], subject: null },
    branches: [],
    operation: "none",
    conflicted: [],
    featureVsBase: null,
    remoteConfigured: null,
    remoteBaseOid: null,
    ...over,
  };
}
const onBase = (oid = A, branch = "main") => ({
  head: { branch, oid, parents: [], subject: "x" },
  branches: [{ name: branch, oid }],
});
const ctx = (over: Partial<TutorialContext> = {}): TutorialContext => ({
  baseBranch: "main",
  featureBranch: "feature",
  ...over,
});
const practice: PracticeRepository = {
  id: "id",
  projectDir: "/p/project",
  remoteDir: "/p/remote.git",
};

describe("checkMission", () => {
  it("lists eleven missions in order", () => {
    expect(MISSIONS).toHaveLength(11);
    expect(MISSIONS[0]).toBe("createRepository");
    expect(MISSIONS[10]).toBe("push");
  });

  it("createRepository / editFile / stageFile", () => {
    expect(checkMission("createRepository", facts(), {}).done).toBe(true);
    expect(checkMission("createRepository", facts({ isRepository: false }), {}).done).toBe(false);
    expect(checkMission("editFile", facts({ seedChanged: true }), {}).done).toBe(true);
    expect(checkMission("stageFile", facts({ seedStaged: true }), {}).done).toBe(true);
    expect(checkMission("stageFile", facts(), {}).done).toBe(false);
  });

  it("staging during editFile completes editFile, and stageFile at once", () => {
    const f = facts({ seedChanged: true, seedStaged: true });
    expect(checkMission("editFile", f, {}).done).toBe(true);
    expect(checkMission("stageFile", f, {}).done).toBe(true);
  });

  it("commit records the base branch, whatever git named it", () => {
    expect(checkMission("commit", facts(), {}).done).toBe(false);
    const c = checkMission("commit", facts(onBase(A, "master")), {});
    expect(c).toEqual({ done: true, record: { baseBranch: "master" } });
  });

  it("an unborn HEAD that names a branch is not a commit", () => {
    expect(
      checkMission(
        "commit",
        facts({ head: { branch: "main", oid: null, parents: [], subject: null } }),
        {},
      ).done,
    ).toBe(false);
  });

  it("createBranch needs HEAD on another existing branch (also main2)", () => {
    expect(checkMission("createBranch", facts(onBase()), ctx()).done).toBe(false);
    const f = facts({
      head: { branch: "main2", oid: A, parents: [], subject: "x" },
      branches: [
        { name: "main", oid: A },
        { name: "main2", oid: A },
      ],
    });
    expect(checkMission("createBranch", f, ctx())).toEqual({
      done: true,
      record: { featureBranch: "main2", featureTipAtBranch: A, baseTipBeforeMerge: A },
    });
  });

  it("extra commits on base before createBranch do not complete it", () => {
    const f = facts({
      head: { branch: "main", oid: B, parents: [A], subject: "y" },
      branches: [{ name: "main", oid: B }],
    });
    expect(checkMission("createBranch", f, ctx()).done).toBe(false);
  });

  it("createBranch with a detached HEAD is not done", () => {
    const f = facts({
      head: { branch: null, oid: A, parents: [], subject: "x" },
      branches: [{ name: "main", oid: A }],
    });
    expect(checkMission("createBranch", f, ctx()).done).toBe(false);
  });

  it("createBranch records the feature and base tips at that moment", () => {
    const f = facts({
      head: { branch: "feature", oid: A, parents: [], subject: "x" },
      branches: [
        { name: "main", oid: A },
        { name: "feature", oid: A },
      ],
    });
    expect(checkMission("createBranch", f, ctx()).record).toEqual({
      featureBranch: "feature",
      featureTipAtBranch: A,
      baseTipBeforeMerge: A,
    });
  });

  it("createBranch records base's own tip, not HEAD's, as baseTipBeforeMerge", () => {
    const f = facts({
      head: { branch: "feature", oid: A, parents: [], subject: "x" },
      branches: [
        { name: "main", oid: B },
        { name: "feature", oid: A },
      ],
    });
    expect(checkMission("createBranch", f, ctx()).record?.baseTipBeforeMerge).toBe(B);
  });

  it("createBranch hints to check out a new branch that exists but is not checked out", () => {
    const f = facts({
      head: { branch: "main", oid: A, parents: [], subject: "x" },
      branches: [
        { name: "main", oid: A },
        { name: "feature", oid: A },
      ],
    });
    expect(checkMission("createBranch", f, ctx())).toEqual({
      done: false,
      hint: "checkoutNewBranch",
    });
  });

  it("commitOnBranch while on base hints onBaseBranch", () => {
    const f = facts({
      head: { branch: "main", oid: B, parents: [A], subject: "y" },
      branches: [
        { name: "main", oid: B },
        { name: "feature", oid: A },
      ],
      featureVsBase: { ahead: 0, behind: 1, baseContainsFeature: true },
    });
    expect(checkMission("commitOnBranch", f, ctx({ featureTipAtBranch: A }))).toEqual({
      done: false,
      hint: "onBaseBranch",
    });
  });

  it("commitOnBranch needs the feature ahead", () => {
    const f = facts({
      branches: [
        { name: "main", oid: A },
        { name: "feature", oid: B },
      ],
      featureVsBase: { ahead: 1, behind: 0, baseContainsFeature: false },
    });
    expect(checkMission("commitOnBranch", f, ctx({ featureTipAtBranch: A }))).toEqual({
      done: true,
    });
    const none = facts({
      branches: [
        { name: "main", oid: A },
        { name: "feature", oid: A },
      ],
      featureVsBase: { ahead: 0, behind: 0, baseContainsFeature: true },
    });
    expect(checkMission("commitOnBranch", none, ctx({ featureTipAtBranch: A })).done).toBe(false);
  });

  it("commit on feature then fast-forward merge before it was checked: both done", () => {
    const f = facts({
      head: { branch: "main", oid: B, parents: [A], subject: "x" },
      branches: [
        { name: "main", oid: B },
        { name: "feature", oid: B },
      ],
      featureVsBase: { ahead: 0, behind: 0, baseContainsFeature: true },
    });
    const c = ctx({ featureTipAtBranch: A, baseTipBeforeMerge: A });
    expect(checkMission("commitOnBranch", f, c).done).toBe(true);
    expect(checkMission("merge", f, c).done).toBe(true);
  });

  it("running ahead: staging then committing before facts refresh completes earlier missions", () => {
    const f = facts(onBase());
    expect(checkMission("editFile", f, {}).done).toBe(true);
    expect(checkMission("stageFile", f, {}).done).toBe(true);
  });

  it("a deleted feature branch gives featureMissing", () => {
    const f = facts({ ...onBase(), featureVsBase: null });
    for (const id of ["commitOnBranch", "merge", "makeConflict"] as const) {
      expect(checkMission(id, f, ctx())).toEqual({ done: false, hint: "featureMissing" });
    }
  });

  describe("merge", () => {
    const merged = (tip: string, extra: Partial<PracticeFacts> = {}) =>
      facts({
        head: { branch: "main", oid: tip, parents: [], subject: "m" },
        branches: [
          { name: "main", oid: tip },
          { name: "feature", oid: B },
        ],
        featureVsBase: { ahead: 0, behind: 0, baseContainsFeature: true },
        ...extra,
      });
    it("is done once base moved and contains the feature (fast-forward)", () => {
      expect(checkMission("merge", merged(B), ctx({ baseTipBeforeMerge: A })).done).toBe(true);
    });
    it("is done for a non-fast-forward merge commit", () => {
      expect(checkMission("merge", merged(D), ctx({ baseTipBeforeMerge: C })).done).toBe(true);
    });
    it("is NOT done when the feature was reset back to base's tip", () => {
      const f = facts({
        ...onBase(A),
        branches: [
          { name: "main", oid: A },
          { name: "feature", oid: A },
        ],
        featureVsBase: { ahead: 0, behind: 0, baseContainsFeature: true },
      });
      expect(checkMission("merge", f, ctx({ baseTipBeforeMerge: A })).done).toBe(false);
    });
    it("hints wrongBranch when HEAD is not on base", () => {
      const f = facts({
        head: { branch: "feature", oid: B, parents: [], subject: "x" },
        branches: [
          { name: "main", oid: A },
          { name: "feature", oid: B },
        ],
        featureVsBase: { ahead: 1, behind: 0, baseContainsFeature: false },
      });
      expect(checkMission("merge", f, ctx({ baseTipBeforeMerge: A }))).toEqual({
        done: false,
        hint: "wrongBranch",
      });
    });
  });

  describe("makeConflict / resolveConflict", () => {
    const merging = facts({
      head: { branch: "main", oid: C, parents: [A], subject: "x" },
      branches: [
        { name: "main", oid: C },
        { name: "feature", oid: B },
      ],
      operation: "merging",
      conflicted: ["hello.txt"],
      featureVsBase: { ahead: 1, behind: 1, baseContainsFeature: false },
    });
    it("makeConflict records the base oid", () => {
      expect(checkMission("makeConflict", merging, ctx())).toEqual({
        done: true,
        record: { conflictBaseOid: C },
      });
      expect(checkMission("makeConflict", { ...merging, conflicted: [] }, ctx()).done).toBe(false);
    });
    it("makeConflict on the feature branch (base merged into it) is a wrongBranch hint", () => {
      const reversed = {
        ...merging,
        head: { branch: "feature", oid: B, parents: [A], subject: "x" },
      };
      expect(checkMission("makeConflict", reversed, ctx())).toEqual({
        done: false,
        hint: "wrongBranch",
      });
      expect(checkMission("makeConflict", { ...reversed, operation: "none" }, ctx())).toEqual({
        done: false,
      });
    });
    it("resolveConflict off the base branch is a wrongBranch hint", () => {
      const f = facts({
        head: { branch: "feature", oid: D, parents: [B, C], subject: "m" },
        branches: [
          { name: "main", oid: C },
          { name: "feature", oid: D },
        ],
      });
      expect(checkMission("resolveConflict", f, ctx({ conflictBaseOid: B }))).toEqual({
        done: false,
        hint: "wrongBranch",
      });
    });
    it("not done while merging", () => {
      expect(checkMission("resolveConflict", merging, ctx({ conflictBaseOid: C })).done).toBe(
        false,
      );
    });
    it("hints mergeAborted after an abort", () => {
      const aborted = { ...merging, operation: "none" as const, conflicted: [] };
      expect(checkMission("resolveConflict", aborted, ctx({ conflictBaseOid: C }))).toEqual({
        done: false,
        hint: "mergeAborted",
      });
    });
    it("an aborted conflict merge on a two-parent HEAD hints mergeAborted", () => {
      const f = facts({
        head: { branch: "main", oid: C, parents: [A, D], subject: "m" },
        branches: [
          { name: "main", oid: C },
          { name: "feature", oid: B },
        ],
      });
      expect(checkMission("resolveConflict", f, ctx({ conflictBaseOid: C }))).toEqual({
        done: false,
        hint: "mergeAborted",
      });
    });
    it("a deleted feature branch hints featureMissing, not mergeAborted", () => {
      const f = facts({
        head: { branch: "main", oid: C, parents: [A], subject: "m" },
        branches: [{ name: "main", oid: C }],
      });
      expect(checkMission("resolveConflict", f, ctx({ conflictBaseOid: C })).hint).toBe(
        "featureMissing",
      );
    });
    it("done on a two-parent commit whose first parent is the recorded base", () => {
      const f = facts({
        head: { branch: "main", oid: D, parents: [C, B], subject: "m" },
        branches: [{ name: "main", oid: D }],
      });
      expect(checkMission("resolveConflict", f, ctx({ conflictBaseOid: C })).done).toBe(true);
    });
    it("an earlier non-FF merge (two parents) is not a resolution", () => {
      const f = facts({
        head: { branch: "main", oid: D, parents: [A, B], subject: "m" },
        branches: [{ name: "main", oid: D }],
      });
      expect(checkMission("resolveConflict", f, ctx({ conflictBaseOid: C })).done).toBe(false);
    });
  });

  it("addRemote / push", () => {
    expect(checkMission("addRemote", facts({ remoteConfigured: "origin" }), {}).done).toBe(true);
    expect(checkMission("addRemote", facts(), {}).done).toBe(false);
    const f = facts({ ...onBase(A), remoteBaseOid: A });
    expect(checkMission("push", f, ctx()).done).toBe(true);
    expect(checkMission("push", { ...f, remoteBaseOid: B }, ctx()).done).toBe(false);
    expect(checkMission("push", { ...f, remoteBaseOid: null }, ctx()).done).toBe(false);
  });

  it("a deleted practice folder is never done and never throws", () => {
    const gone = facts({
      exists: false,
      isRepository: false,
      seedChanged: true,
      remoteConfigured: "origin",
    });
    for (const id of MISSIONS) {
      expect(() => checkMission(id, gone, ctx({ conflictBaseOid: C }))).not.toThrow();
      expect(checkMission(id, gone, ctx({ conflictBaseOid: C })).done).toBe(false);
    }
    const notRepo = facts({ isRepository: false });
    expect(checkMission("createRepository", notRepo, {}).done).toBe(false);
  });
});

describe("terminalEquivalent", () => {
  const f = facts(onBase());
  it("lists the idiomatic commands", () => {
    expect(terminalEquivalent("createRepository", f, {}, practice)).toEqual(["git init"]);
    expect(terminalEquivalent("stageFile", f, {}, practice)).toEqual(["git add hello.txt"]);
    expect(terminalEquivalent("merge", f, ctx(), practice)).toEqual([
      "git switch main",
      "git merge feature",
    ]);
    expect(terminalEquivalent("resolveConflict", f, ctx(), practice)).toEqual([
      "git add hello.txt",
      "git commit",
    ]);
    expect(terminalEquivalent("addRemote", f, ctx(), practice)).toEqual([
      "git remote add origin /p/remote.git",
    ]);
    expect(terminalEquivalent("push", f, ctx(), practice)).toEqual(["git push -u origin main"]);
  });
  it("uses the HEAD subject for the commit message", () => {
    const g = facts({ head: { branch: "main", oid: A, parents: [], subject: "Add it" } });
    expect(terminalEquivalent("commit", g, {}, practice)).toEqual(["git commit -m 'Add it'"]);
    expect(terminalEquivalent("commit", facts(), {}, practice)).toEqual(["git commit -m message"]);
  });
  it("quotes a branch named it's", () => {
    const g = facts({
      head: { branch: "it's", oid: A, parents: [], subject: "x" },
      branches: [
        { name: "main", oid: A },
        { name: "it's", oid: A },
      ],
    });
    expect(terminalEquivalent("createBranch", g, ctx(), practice)).toEqual([
      "git switch -c 'it'\\''s'",
    ]);
  });
});
