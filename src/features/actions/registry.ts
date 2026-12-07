import type { ShortcutId } from "../../app/shortcuts";
import type { ReturnFocus } from "../../design/primitives";
import type { WriteCommandKind } from "./commandText";

/** What a ref or commit Action acts on (a sidebar row, a graph row or a graph ref label). */
export type RefTarget =
  | { kind: "local"; name: string }
  /** `fullName` is the remote branch's short name, e.g. `origin/main`. */
  | { kind: "remote"; fullName: string }
  | { kind: "tag"; name: string }
  | { kind: "commit"; id: string }
  /** `id` is the stash commit (`StashEntry.target`): it pins the entry if the list shifts. */
  | { kind: "stash"; index: number; id: string };

/**
 * Every Action ggit offers. Its title and one-line description are the i18n keys
 * `actions.<id>.title` and `actions.<id>.description`.
 */
export type ActionId =
  // Global (toolbar, palette, shortcuts)
  | "newBranch"
  /** Palette: pick a ref, then create a branch from it. */
  | "newBranchFrom"
  /** Palette: pick a branch, then check it out. */
  | "checkoutBranch"
  /** Palette: pick a branch, then one of its Actions. */
  | "branchActions"
  /** Palette: pick a tag, then one of its Actions. */
  | "tagActions"
  /** Palette: pick a stash, then one of its Actions. */
  | "stashActions"
  | "stash"
  | "popStash"
  | "mergeInto"
  | "abortMerge"
  /** Listed only while a rebase is in progress. */
  | "abortRebase"
  /** Listed only while a rebase is in progress: `git rebase --continue`. */
  | "continueRebase"
  /**
   * Listed only while a merge is in progress: selects the WIP row and focuses the commit
   * composer (which makes the merge commit); it commits nothing by itself.
   */
  | "commitMerge"
  // Conflicted files (the Changes panel's conflict rows and the Conflict View)
  /** Every given path resolved to our side, as one plan. */
  | "takeOurs"
  /** Every given path resolved to their side, as one plan. */
  | "takeTheirs"
  /** Every given path staged as it is on disk now, as one plan. */
  | "markResolved"
  /** One path in the configured external mergetool (opens the Conflict View to wait). */
  | "openMergetool"
  // Remotes (network Actions run through `useNetworkAction`)
  | "fetch"
  | "pull"
  | "push"
  | "forcePush"
  | "addRemote"
  /** One remote (the sidebar's remote menu). */
  | "removeRemote"
  | "commandPalette"
  | "toggleCommandLog"
  /** Turns the Command Preview setting on or off (a checked row in the palette). */
  | "toggleCommandPreview"
  /** Opens the Settings dialog. */
  | "openSettings"
  | "refresh"
  // The app (any state, also with no repository open)
  /** Native folder picker, then a Repository Tab. */
  | "openRepository"
  /** Clone Repository dialog: URL and destination, then a Repository Tab. */
  | "cloneRepository"
  /** New Repository dialog: `git init` in a folder, then a Repository Tab. */
  | "newRepository"
  /** An empty tab showing the Welcome Screen. */
  | "newTab"
  | "startTutorial"
  // One ref or commit (context and More menus)
  | "checkout"
  | "checkoutDetached"
  | "merge"
  | "newBranchHere"
  | "newTagHere"
  | "renameBranch"
  | "deleteBranch"
  | "deleteTag"
  | "applyStash"
  | "dropStash";

export interface ActionSpec {
  /** Runs (or prepares) a git write: guarded by `useGitAction` and repository operations. */
  git: boolean;
  /** The git command its tooltip shows; `null` for Actions that run no git command. */
  command: WriteCommandKind | null;
  /** Key in the shortcut table (`src/app/shortcuts.ts`). */
  shortcut?: ShortcutId;
  /** Removes something: danger styling in menus. */
  destructive?: boolean;
  /** Talks to a remote: one at a time per repository (see `useNetworkAction`). */
  network?: boolean;
}

/** The registry: one definition per Action, shared by the toolbar, menus and palette. */
export const ACTION_SPECS: Record<ActionId, ActionSpec> = {
  newBranch: { git: true, command: "createBranchCheckout", shortcut: "newBranch" },
  newBranchFrom: { git: true, command: "createBranchCheckout" },
  checkoutBranch: { git: true, command: "checkout" },
  branchActions: { git: false, command: null },
  tagActions: { git: false, command: null },
  stashActions: { git: false, command: null },
  stash: { git: true, command: "stash", shortcut: "stash" },
  popStash: { git: true, command: "stashPop", shortcut: "popStash" },
  mergeInto: { git: true, command: "merge" },
  abortMerge: { git: true, command: "mergeAbort" },
  abortRebase: { git: true, command: "rebaseAbort" },
  continueRebase: { git: true, command: "rebaseContinue" },
  commitMerge: { git: true, command: "commit" },
  takeOurs: { git: true, command: "takeOurs" },
  takeTheirs: { git: true, command: "takeTheirs" },
  markResolved: { git: true, command: "markResolved" },
  openMergetool: { git: true, command: "mergetool" },
  fetch: { git: true, network: true, command: "fetch", shortcut: "fetch" },
  pull: { git: true, network: true, command: "pull", shortcut: "pull" },
  push: { git: true, network: true, command: "push", shortcut: "push" },
  forcePush: { git: true, network: true, command: "forcePush", destructive: true },
  addRemote: { git: true, command: "addRemote" },
  removeRemote: { git: true, command: "removeRemote", destructive: true },
  commandPalette: { git: false, command: null, shortcut: "commandPalette" },
  toggleCommandLog: { git: false, command: null, shortcut: "toggleCommandLog" },
  toggleCommandPreview: { git: false, command: null },
  openSettings: { git: false, command: null, shortcut: "settings" },
  startTutorial: { git: false, command: null },
  refresh: { git: false, command: null },
  openRepository: { git: false, command: null, shortcut: "openRepository" },
  cloneRepository: { git: false, command: null },
  newRepository: { git: false, command: null },
  newTab: { git: false, command: null, shortcut: "newTab" },
  checkout: { git: true, command: "checkout" },
  checkoutDetached: { git: true, command: "checkoutDetached" },
  merge: { git: true, command: "merge" },
  newBranchHere: { git: true, command: "createBranchCheckout" },
  newTagHere: { git: true, command: "createTag" },
  renameBranch: { git: true, command: "renameBranch" },
  deleteBranch: { git: true, command: "deleteBranch", destructive: true },
  deleteTag: { git: true, command: "deleteTag", destructive: true },
  applyStash: { git: true, command: "stashApply" },
  dropStash: { git: true, command: "stashDrop", destructive: true },
};

export const ACTION_IDS = Object.keys(ACTION_SPECS) as ActionId[];

/** What the control running an Action knows better than the Action itself. */
export interface PerformOptions {
  /**
   * Where focus goes once the Action's dialog closes (e.g. the graph, when the control
   * that ran it goes away with the write). Only git writes use it.
   */
  returnFocus?: ReturnFocus;
}

/** One Action, resolved for the current repository state: what menus, toolbar and palette show. */
export interface RepoAction {
  id: ActionId;
  title: string;
  /** One-line explanation (tooltip, palette). */
  description: string;
  /** The git command, for display (from `describeCommand`); empty when it runs none. */
  command: string;
  /** `"Mod+Shift+N"` form, as `Kbd` uses. */
  shortcut?: string;
  destructive?: boolean;
  disabled: boolean;
  /** Why it is disabled, in plain language; set exactly when `disabled`. */
  disabledReason?: string;
  /** A setting it turns on or off: whether it is on now. Absent for other Actions. */
  checked?: boolean;
  /** Runs the Action; does nothing while it is disabled. */
  perform(options?: PerformOptions): void;
}
