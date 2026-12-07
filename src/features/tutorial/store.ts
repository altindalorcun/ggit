import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { PracticeFacts } from "../../ipc/bindings/PracticeFacts";
import type { PracticeRepository } from "../../ipc/bindings/PracticeRepository";
import { checkMission, MISSIONS, type TutorialContext } from "./missions";

export const TUTORIAL_STORAGE_KEY = "ggit.tutorial.v1";

export type TutorialStatus = "notStarted" | "active" | "finished" | "ended";
const STATUSES: readonly TutorialStatus[] = ["notStarted", "active", "finished", "ended"];

export interface TutorialState {
  status: TutorialStatus;
  practice: PracticeRepository | null;
  /** Index into `MISSIONS`. */
  mission: number;
  /** The current mission is done and its explanation is showing. */
  explaining: boolean;
  context: TutorialContext;
  collapsed: boolean;
  firstLaunchSeen: boolean;
}

const INITIAL: TutorialState = {
  status: "notStarted",
  practice: null,
  mission: 0,
  explaining: false,
  context: {},
  collapsed: false,
  firstLaunchSeen: false,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function validPractice(v: unknown): PracticeRepository | null {
  if (!isRecord(v)) return null;
  const id = str(v.id);
  const projectDir = str(v.projectDir);
  const remoteDir = str(v.remoteDir);
  return id && projectDir && remoteDir ? { id, projectDir, remoteDir } : null;
}

function validContext(v: unknown): TutorialContext {
  if (!isRecord(v)) return {};
  const out: TutorialContext = {};
  const baseBranch = str(v.baseBranch);
  const featureBranch = str(v.featureBranch);
  const conflictBaseOid = str(v.conflictBaseOid);
  const baseTipBeforeMerge = str(v.baseTipBeforeMerge);
  const featureTipAtBranch = str(v.featureTipAtBranch);
  if (baseBranch) out.baseBranch = baseBranch;
  if (featureBranch) out.featureBranch = featureBranch;
  if (conflictBaseOid) out.conflictBaseOid = conflictBaseOid;
  if (baseTipBeforeMerge) out.baseTipBeforeMerge = baseTipBeforeMerge;
  if (featureTipAtBranch) out.featureTipAtBranch = featureTipAtBranch;
  return out;
}

/** Saved state back into shape; anything unusable gives a fresh `notStarted`. */
function sanitize(saved: unknown): TutorialState {
  if (!isRecord(saved)) return INITIAL;
  const firstLaunchSeen = saved.firstLaunchSeen === true;
  const status = STATUSES.find((s) => s === saved.status);
  const mission = saved.mission;
  const practice = validPractice(saved.practice);
  if (
    status === undefined ||
    typeof mission !== "number" ||
    !Number.isInteger(mission) ||
    mission < 0 ||
    mission >= MISSIONS.length
  ) {
    return { ...INITIAL, firstLaunchSeen };
  }
  if ((status === "active" || status === "finished") && practice === null) {
    return { ...INITIAL, firstLaunchSeen };
  }
  const context = validContext(saved.context);
  // A Mission needs what the earlier ones recorded; without it the state cannot continue.
  const needs: (keyof TutorialContext)[] = [];
  if (mission >= 4) needs.push("baseBranch");
  if (mission >= 5) needs.push("featureBranch", "featureTipAtBranch", "baseTipBeforeMerge");
  if (mission >= 8) needs.push("conflictBaseOid");
  if (
    (status === "active" || status === "finished") &&
    needs.some((k) => context[k] === undefined)
  ) {
    return { ...INITIAL, firstLaunchSeen };
  }
  return {
    status,
    practice: status === "active" || status === "finished" ? practice : null,
    mission,
    explaining: saved.explaining === true,
    context,
    collapsed: saved.collapsed === true,
    firstLaunchSeen,
  };
}

export const useTutorial = create<TutorialState>()(
  persist(() => INITIAL, {
    name: TUTORIAL_STORAGE_KEY,
    version: 1,
    storage: createJSONStorage(() => localStorage),
    migrate: (persisted) => persisted as TutorialState,
    partialize: (s): TutorialState => ({
      status: s.status,
      practice: s.practice,
      mission: s.mission,
      explaining: s.explaining,
      context: s.context,
      collapsed: s.collapsed,
      firstLaunchSeen: s.firstLaunchSeen,
    }),
    merge: (persisted, current) => ({ ...current, ...sanitize(persisted) }),
  }),
);

/** The newest facts seen, so `nextMission` can tell whether the user ran ahead. */
let latestFacts: PracticeFacts | undefined;

/**
 * Takes new facts: completes the current Mission when they say it is done (recording what
 * later Missions need). Pass `undefined` to forget the facts.
 */
export function applyFacts(facts: PracticeFacts | undefined): void {
  latestFacts = facts;
  if (facts === undefined) return;
  const s = useTutorial.getState();
  if (s.status !== "active" || s.explaining) return;
  const id = MISSIONS[s.mission];
  if (id === undefined) return;
  const check = checkMission(id, facts, s.context);
  if (!check.done) return;
  const last = s.mission === MISSIONS.length - 1;
  useTutorial.setState({
    context: { ...s.context, ...check.record },
    explaining: true,
    status: last ? "finished" : "active",
  });
}

/** Moves to the next Mission; one the user already did goes straight to its explanation. */
export function nextMission(): void {
  const s = useTutorial.getState();
  if (s.status !== "active" || !s.explaining || s.mission >= MISSIONS.length - 1) return;
  useTutorial.setState({ mission: s.mission + 1, explaining: false });
  applyFacts(latestFacts);
}

/** The practice folder while Mission 1 (make it a repository) is still to do, else `undefined`. */
export function practiceInitDir(): string | undefined {
  const s = useTutorial.getState();
  return s.status === "active" && s.mission === 0 && !s.explaining && s.practice !== null
    ? s.practice.projectDir
    : undefined;
}

/** Collapses the panel to its pill, or expands it. */
export function setCollapsed(collapsed: boolean): void {
  useTutorial.setState({ collapsed });
}

/** The first-launch offer on the Welcome Screen was answered (started or declined). */
export function markFirstLaunchSeen(): void {
  useTutorial.setState({ firstLaunchSeen: true });
}

/** From the last Mission's explanation to the Finished summary. */
export function showSummary(): void {
  const s = useTutorial.getState();
  if (s.status !== "finished" || !s.explaining) return;
  useTutorial.setState({ explaining: false });
}

/**
 * "Keep it" on the Finished summary: the Practice Repository stays (still recorded, so
 * the next start cleans it up) and the panel goes away.
 */
export function keepPractice(): void {
  const s = useTutorial.getState();
  if (s.status !== "finished") return;
  useTutorial.setState({ collapsed: true, explaining: false });
}
