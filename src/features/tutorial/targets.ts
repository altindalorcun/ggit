import type { MissionId } from "./missions";

/**
 * The names of the elements a Mission's "Show me" can point at, set on them as
 * `data-tutorial-target`. The single list of them: add one here before using it.
 */
export const TUTORIAL_TARGETS = {
  /**
   * The Tutorial panel's own New Repository… button: it starts in the practice folder,
   * which the Welcome Screen's action only does while Mission 1 runs.
   */
  newRepository: "newRepository",
  /** The Changes panel's Stage All button. */
  stage: "stage",
  /** The commit composer under the Changes panel. */
  commitComposer: "commitComposer",
  /** The toolbar's Branch action. */
  toolbarBranch: "toolbarBranch",
  /** The toolbar's Push action. */
  toolbarPush: "toolbarPush",
  /** The sidebar's Local branches section. */
  localBranches: "localBranches",
  /** The Merge Banner, shown while a merge is in progress. */
  mergeBanner: "mergeBanner",
} as const;

export type TutorialTarget = (typeof TUTORIAL_TARGETS)[keyof typeof TUTORIAL_TARGETS];

/** Where "Show me" points for each Mission; `null`: the panel's own buttons do it. */
export const MISSION_TARGETS: Record<MissionId, TutorialTarget | null> = {
  createRepository: TUTORIAL_TARGETS.newRepository,
  editFile: null,
  stageFile: TUTORIAL_TARGETS.stage,
  commit: TUTORIAL_TARGETS.commitComposer,
  createBranch: TUTORIAL_TARGETS.toolbarBranch,
  commitOnBranch: TUTORIAL_TARGETS.commitComposer,
  merge: TUTORIAL_TARGETS.localBranches,
  makeConflict: TUTORIAL_TARGETS.localBranches,
  resolveConflict: TUTORIAL_TARGETS.mergeBanner,
  addRemote: null,
  push: TUTORIAL_TARGETS.toolbarPush,
};

/** The attribute that marks an element as `target`; spread it onto the element. */
export function tutorialTarget(target: TutorialTarget): { "data-tutorial-target": TutorialTarget } {
  return { "data-tutorial-target": target };
}

/** The element marked as `target`, if it is on screen. */
export function findTarget(target: TutorialTarget): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-tutorial-target="${target}"]`);
}
