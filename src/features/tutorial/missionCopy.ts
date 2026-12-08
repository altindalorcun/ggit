import type { MissionHint, MissionId } from "./missions";

/** How many numbered steps each Mission's copy has (`tutorial.missions.<id>.steps.1…n`). */
export const MISSION_STEP_COUNT: Record<MissionId, number> = {
  createRepository: 2,
  editFile: 2,
  stageFile: 2,
  commit: 2,
  createBranch: 2,
  commitOnBranch: 2,
  merge: 2,
  makeConflict: 3,
  resolveConflict: 3,
  addRemote: 2,
  push: 2,
};

export const TUTORIAL_HINTS: readonly MissionHint[] = [
  "mergeAborted",
  "featureMissing",
  "wrongBranch",
  "onBaseBranch",
  "checkoutNewBranch",
];

/** The i18n key of a Mission's `part`. */
export function missionKey(id: MissionId, part: "title" | "goal" | "explain"): string {
  return `tutorial.missions.${id}.${part}`;
}

/** The i18n keys of a Mission's numbered steps, in order. */
export function stepKeys(id: MissionId): string[] {
  return Array.from(
    { length: MISSION_STEP_COUNT[id] },
    (_, i) => `tutorial.missions.${id}.steps.${i + 1}`,
  );
}

/** Every i18n key a Mission's copy needs. */
export function missionCopyKeys(id: MissionId): string[] {
  return [
    missionKey(id, "title"),
    missionKey(id, "goal"),
    ...stepKeys(id),
    missionKey(id, "explain"),
  ];
}
