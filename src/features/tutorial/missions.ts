import type { PracticeFacts } from "../../ipc/bindings/PracticeFacts";
import type { PracticeRepository } from "../../ipc/bindings/PracticeRepository";
import { formatCommand } from "../actions/commandText";

export const MISSIONS = [
  "createRepository",
  "editFile",
  "stageFile",
  "commit",
  "createBranch",
  "commitOnBranch",
  "merge",
  "makeConflict",
  "resolveConflict",
  "addRemote",
  "push",
] as const;
export type MissionId = (typeof MISSIONS)[number];

/** What earlier Missions learned about the Practice Repository, kept for later ones. */
export interface TutorialContext {
  baseBranch?: string;
  featureBranch?: string;
  conflictBaseOid?: string;
  /** The base branch's tip when the feature branch was created: a real merge moves it. */
  baseTipBeforeMerge?: string;
  /** The feature branch's tip when it was created: a commit on it moves the tip. */
  featureTipAtBranch?: string;
}
export type MissionHint =
  "mergeAborted" | "featureMissing" | "wrongBranch" | "onBaseBranch" | "checkoutNewBranch";
export interface MissionCheck {
  done: boolean;
  hint?: MissionHint;
  record?: Partial<TutorialContext>;
}

/** The seed file every practice Mission works on. */
export const SEED_FILE = "hello.txt";
const NOT_DONE: MissionCheck = { done: false };

function tip(facts: PracticeFacts, branch: string | undefined): string | undefined {
  if (branch === undefined) return undefined;
  return facts.branches.find((b) => b.name === branch)?.oid;
}

function hasBranch(facts: PracticeFacts, branch: string | undefined): boolean {
  return tip(facts, branch) !== undefined;
}

/** The feature branch was named earlier but no longer exists. */
function featureGone(facts: PracticeFacts, ctx: TutorialContext): boolean {
  return ctx.featureBranch !== undefined && !hasBranch(facts, ctx.featureBranch);
}

/**
 * Whether the user has finished `id`, judged from the Practice Repository's facts alone.
 * Never throws; a missing folder or repository is never done.
 */
export function checkMission(
  id: MissionId,
  facts: PracticeFacts,
  ctx: TutorialContext,
): MissionCheck {
  if (!facts.exists || !facts.isRepository) return NOT_DONE;
  const base = ctx.baseBranch;
  const { head } = facts;
  switch (id) {
    case "createRepository":
      return { done: true };
    case "editFile":
      return { done: facts.seedChanged || facts.seedStaged || head.oid !== null };
    case "stageFile":
      return { done: facts.seedStaged || head.oid !== null };
    case "commit":
      return head.oid !== null && head.branch !== null
        ? { done: true, record: { baseBranch: head.branch } }
        : NOT_DONE;
    case "createBranch": {
      if (
        head.branch !== null &&
        head.oid !== null &&
        base !== undefined &&
        head.branch !== base &&
        hasBranch(facts, head.branch)
      ) {
        const baseTip = tip(facts, base);
        return {
          done: true,
          record: {
            featureBranch: head.branch,
            featureTipAtBranch: head.oid,
            baseTipBeforeMerge: baseTip ?? head.oid,
          },
        };
      }
      // A branch was made (not checked out): the user is still on the base branch.
      if (
        base !== undefined &&
        head.branch === base &&
        facts.branches.some((b) => b.name !== base)
      ) {
        return { done: false, hint: "checkoutNewBranch" };
      }
      return NOT_DONE;
    }
    case "commitOnBranch": {
      if (featureGone(facts, ctx)) return { done: false, hint: "featureMissing" };
      // A feature tip that moved also counts: the user may have merged it already.
      const featureTip = tip(facts, ctx.featureBranch);
      const ahead = facts.featureVsBase !== null && facts.featureVsBase.ahead >= 1;
      const moved = featureTip !== undefined && featureTip !== ctx.featureTipAtBranch;
      if (ahead || moved) return { done: true };
      // Committing on the base branch instead: no progress, so say where to go.
      if (base !== undefined && head.branch === base) return { done: false, hint: "onBaseBranch" };
      return NOT_DONE;
    }
    case "merge": {
      if (featureGone(facts, ctx)) return { done: false, hint: "featureMissing" };
      if (base === undefined) return NOT_DONE;
      if (head.branch !== base) return { done: false, hint: "wrongBranch" };
      const moved = tip(facts, base) !== ctx.baseTipBeforeMerge;
      return { done: facts.featureVsBase?.baseContainsFeature === true && moved };
    }
    case "makeConflict": {
      if (featureGone(facts, ctx)) return { done: false, hint: "featureMissing" };
      if (facts.operation !== "merging") return NOT_DONE;
      // Merging the other way round (base into feature) is no lesson here.
      if (base !== undefined && head.branch !== base) return { done: false, hint: "wrongBranch" };
      return facts.conflicted.includes(SEED_FILE) && head.oid !== null
        ? { done: true, record: { conflictBaseOid: head.oid } }
        : NOT_DONE;
    }
    case "resolveConflict": {
      const done =
        facts.operation === "none" &&
        base !== undefined &&
        head.branch === base &&
        head.parents.length === 2 &&
        ctx.conflictBaseOid !== undefined &&
        head.parents[0] === ctx.conflictBaseOid &&
        facts.conflicted.length === 0;
      if (done) return { done: true };
      if (featureGone(facts, ctx)) return { done: false, hint: "featureMissing" };
      if (
        facts.operation === "none" &&
        ctx.conflictBaseOid !== undefined &&
        head.oid === ctx.conflictBaseOid
      ) {
        return { done: false, hint: "mergeAborted" };
      }
      if (base !== undefined && head.branch !== base) {
        return { done: false, hint: "wrongBranch" };
      }
      return NOT_DONE;
    }
    case "addRemote":
      return { done: facts.remoteConfigured !== null };
    case "push": {
      const baseTip = tip(facts, base);
      return { done: facts.remoteBaseOid !== null && facts.remoteBaseOid === baseTip };
    }
  }
}

/** The plain git commands that do what `id` does in the app, as `git …` lines. */
export function terminalEquivalent(
  id: MissionId,
  facts: PracticeFacts,
  ctx: TutorialContext,
  practice: PracticeRepository,
): string[] {
  const base = ctx.baseBranch ?? facts.head.branch ?? "main";
  const onOther = facts.head.branch !== null && facts.head.branch !== base;
  const feature = ctx.featureBranch ?? (onOther ? facts.head.branch : null) ?? "feature";
  const remote = facts.remoteConfigured ?? "origin";
  const message = facts.head.subject ?? "message";
  switch (id) {
    case "createRepository":
      return [formatCommand(["init"])];
    case "editFile":
      return [formatCommand(["status"])];
    case "stageFile":
      return [formatCommand(["add", SEED_FILE])];
    case "commit":
      return [formatCommand(["commit", "-m", message])];
    case "createBranch":
      return [formatCommand(["switch", "-c", (onOther ? facts.head.branch : null) ?? feature])];
    case "commitOnBranch":
      return [formatCommand(["add", SEED_FILE]), formatCommand(["commit", "-m", message])];
    case "merge":
      return [formatCommand(["switch", base]), formatCommand(["merge", feature])];
    case "makeConflict":
      return [formatCommand(["merge", feature])];
    case "resolveConflict":
      return [formatCommand(["add", SEED_FILE]), formatCommand(["commit"])];
    case "addRemote":
      return [formatCommand(["remote", "add", remote, practice.remoteDir])];
    case "push":
      return [formatCommand(["push", "-u", remote, base])];
  }
}
