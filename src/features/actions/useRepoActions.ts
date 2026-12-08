import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { SHORTCUTS } from "../../app/shortcuts";
import { useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { isWindows } from "../../design/platform";
import { toast } from "../../design/primitives";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import {
  planCheckout,
  planDeleteBranch,
  planDeleteTag,
  planMarkResolved,
  planMerge,
  planMergeAbort,
  planRebaseAbort,
  planRebaseContinue,
  planRemoveRemote,
  planStashApply,
  planStashDrop,
  planStashPop,
  planTakeSide,
  refreshRepository,
} from "../../ipc/repo";
import { useComposerFocus } from "../changes/composerFocus";
import { useStatus } from "../changes/useStatus";
import { markersLeftIn, shouldAsk } from "../conflicts/markersLeft";
import { openInMergetool } from "../conflicts/mergetool";
import { useEffectiveMergetool } from "../conflicts/useMergetoolConfig";
import { useCommandLog } from "../command-log/store";
import { useGitReady } from "../git/useGitReady";
import { WIP, useSelection } from "../graph/selection";
import { usePalette } from "../palette/store";
import { invalidateRepo } from "../repo/invalidateRepo";
import { useRunningOp } from "../remotes/useNetworkOps";
import { headUpstream, useRemoteWrites } from "../remotes/useRemoteWrites";
import { useOpenRepository } from "../repo/useOpenRepository";
import { useRefs } from "../repo/useRefs";
import { launchTutorial } from "../tutorial/launch";
import { useSettingsDialog } from "../settings/useSettingsDialog";
import { useSettings } from "../settings/store";
import { showNewTab } from "../welcome/newTab";
import { useRepoDialogs } from "../welcome/repoDialogs";
import { describeCommand, escapeHidden } from "./commandText";
import type { WriteCommandKind } from "./commandText";
import { useActionDialogs } from "./dialogs";
import type { ActionDialog } from "./dialogs";
import { ACTION_SPECS } from "./registry";
import type { ActionId, PerformOptions, RefTarget, RepoAction } from "./registry";
import { toastGitError } from "./useGitAction";
import { useTabWrite } from "./useTabWrite";
import type { TabWriteOptions } from "./useTabWrite";

/** Interpolation values; `build` escapes every one for display before translating. */
type Params = Record<string, string>;

/** Why an Action is disabled: an `actions.reasons.*` key, translated (and escaped) by `build`. */
interface Reason {
  key: string;
  params?: Params;
}

/** Checkouts: the graph selection follows HEAD (see `useTabWrite`). */
const MOVES_HEAD: TabWriteOptions = { movesHead: true };

/** A merge of `source` (its display name): HEAD's branch moves, and the outcome is told. */
const mergeOf = (source: string): TabWriteOptions => ({ movesHead: true, mergeSource: source });

const reason = (key: string, params?: Params): Reason => ({
  key: `actions.reasons.${key}`,
  params,
});

interface BuildOptions {
  perform(options?: PerformOptions): void;
  /** Interpolation values for the title and description. */
  params?: Params;
  /** Why this Action can't run here, beyond the shared write guards. */
  blocked?: Reason;
  /** Overrides the registry's command (e.g. a remote checkout). */
  command?: WriteCommandKind;
  /**
   * Skips the "operation in progress" guard: only the Actions that finish or leave the
   * operation (Abort, Commit Merge, Continue Rebase) and those resolving its conflicts.
   */
  duringOperation?: boolean;
  /** Leaves out the registry shortcut (it acts on something else here). */
  noShortcut?: boolean;
}

/** HEAD's branch name, `null` when detached or unborn. */
function headBranch(refs: RefsSnapshot | undefined): string | null {
  return refs?.head.kind === "branch" ? refs.head.name : null;
}

/** HEAD as an Action target: its branch, its commit when detached, `null` when unborn. */
function headTarget(refs: RefsSnapshot): RefTarget | null {
  switch (refs.head.kind) {
    case "branch":
      return refs.head.target === null ? null : { kind: "local", name: refs.head.name };
    case "detached":
      return { kind: "commit", id: refs.head.target };
    case "unborn":
      return null;
  }
}

/** The plain-language name of what HEAD is on, for titles such as "Merge x into main". */
export function headLabel(refs: RefsSnapshot | undefined): string {
  if (refs?.head.kind === "detached") return refs.head.target.slice(0, 7);
  return refs?.head.name ?? "HEAD";
}

/** Why no git Action can start now, or `undefined` when they can. */
function writeBlock(
  state: {
    repoId: string | null;
    ready: boolean;
    busy: boolean;
    pulling: boolean;
    mergetool: boolean;
  },
  refs: RefsSnapshot | undefined,
  duringOperation: boolean,
): Reason | undefined {
  if (state.repoId === null) return reason("opening");
  if (!state.ready) return reason("gitUnavailable");
  if (state.pulling) return reason("pulling");
  if (state.mergetool) return reason("mergetool");
  if (state.busy) return reason("busy");
  if (refs === undefined) return reason("loading");
  if (!duringOperation && refs.operation !== "none") {
    return reason(`operation.${refs.operation}`);
  }
  return undefined;
}

/**
 * Shared plumbing of `useRepoActions` and `useTargetActions`: the tab's refs, the write
 * path, and `build`, which resolves a registry entry into a `RepoAction`.
 */
function useActionContext(tab: RepoTab) {
  const { t } = useTranslation();
  const repoId = tab.repoId;
  const { write: tabWrite, busy, pulling, mergetool } = useTabWrite(tab);
  const { ready } = useGitReady();
  const networkRunning = useRunningOp(repoId) !== undefined;
  const refs = useRefs(repoId).data;
  const openDialog = useActionDialogs((s) => s.open);

  /**
   * The one place Action copy is translated: every interpolated value (ref names, stash
   * messages) has its hidden and bidi characters spelled out first.
   */
  const localize = (key: string, params: Params = {}): string =>
    t(key, Object.fromEntries(Object.entries(params).map(([k, v]) => [k, escapeHidden(v)])));

  function build(actionId: ActionId, opts: BuildOptions): RepoAction {
    const spec = ACTION_SPECS[actionId];
    const guard = spec.git
      ? writeBlock({ repoId, ready, busy, pulling, mergetool }, refs, opts.duringOperation ?? false)
      : undefined;
    // One network operation per repository at a time.
    const network = spec.network && networkRunning ? reason("networkBusy") : undefined;
    const blocked = guard ?? network ?? opts.blocked;
    const why = blocked && localize(blocked.key, blocked.params);
    const command = opts.command ?? spec.command;
    return {
      id: actionId,
      title: localize(`actions.${actionId}.title`, opts.params),
      description: localize(`actions.${actionId}.description`, opts.params),
      command: command === null ? "" : describeCommand(command),
      shortcut: spec.shortcut && !opts.noShortcut ? SHORTCUTS[spec.shortcut] : undefined,
      destructive: spec.destructive ?? false,
      disabled: why !== undefined,
      disabledReason: why,
      perform: (options) => {
        if (why === undefined) opts.perform(options);
      },
    };
  }

  /** Plans and runs a write through `useTabWrite` (Command Preview, Risky dialog, toasts). */
  const write =
    (makePlan: (repoId: string) => Promise<OpPlanView>, opts?: TabWriteOptions) =>
    (options?: PerformOptions) =>
      tabWrite(makePlan, { ...opts, returnFocus: options?.returnFocus });
  const dialog = (d: ActionDialog) => () => openDialog(d, tab.id);
  const toastError = (e: unknown) => toastGitError(e, t);

  return { refs, repoId, build, write, dialog, toastError };
}

type ActionContext = ReturnType<typeof useActionContext>;

/**
 * The repository-wide Actions of a tab: the network ones (Pull, Push, Force Push, Fetch)
 * first, then registry order: what the toolbar, the palette and the shortcuts run. Commit
 * Merge and Abort Merge (Continue Rebase and Abort Rebase) are listed only while a merge
 * (a rebase) is in progress; finishing waits for the conflicts to be resolved. The
 * pickers (Create Branch From…, Check Out Branch…, Branch…, Tag…, Stash…, Merge a Branch
 * into…) open the palette at that step.
 */
export function useRepoActions(tab: RepoTab): RepoAction[] {
  const { refs, repoId, build, write, dialog, toastError } = useActionContext(tab);
  const windowActions = useWindowActions(true);
  const commandPreview = useCommandPreviewAction();
  const toggleCommandLog = useCommandLog((s) => s.toggle);
  const showPalette = usePalette((s) => s.show);
  const showSettings = useSettingsDialog((s) => s.show);
  const status = useStatus(repoId).data;
  // Unknown (still loading, or unreadable) is not "clean": git has the last word then.
  const clean = status?.isClean === true;
  // Unknown status: the refs' count stands in; unknown unstaged changes are git's to refuse.
  const conflictsLeft = (status?.conflicted.length ?? refs?.conflictedCount ?? 0) > 0;
  const unstagedLeft = (status?.unstaged.length ?? 0) > 0;
  const select = useSelection((s) => s.select);
  const focusComposer = useComposerFocus((s) => s.requestFocus);
  const head = refs ? headTarget(refs) : null;
  const newest = refs?.stashes[0];
  const remote = useRemoteWrites(tab);
  const openDialog = useActionDialogs((s) => s.open);
  const branch = headBranch(refs);
  const remoteCount = refs?.remotes.length ?? 0;
  const upstream = headUpstream(refs);
  // Loading refs is the shared guard's to say.
  const noRemotes = refs && remoteCount === 0 ? reason("noRemotes") : undefined;
  const noBranch = refs && (branch === null || head === null) ? reason("noBranch") : undefined;
  const pullBlock =
    noRemotes ??
    noBranch ??
    (refs && upstream === null ? reason("noUpstream", { name: branch ?? "" }) : undefined);
  /** Push or force push: a branch with no upstream asks which remote when there are several. */
  const push =
    (force: boolean) =>
    (options?: PerformOptions): void => {
      if (upstream === null && remoteCount > 1) openDialog({ kind: "push", force }, tab.id);
      else void remote.push(null, force, options?.returnFocus);
    };

  const actions = [
    build("pull", {
      perform: (options) => void remote.pull("configured", options?.returnFocus),
      blocked: pullBlock,
    }),
    build("push", { perform: push(false), blocked: noRemotes ?? noBranch }),
    build("forcePush", { perform: push(true), blocked: noRemotes ?? noBranch }),
    build("fetch", {
      perform: (options) => void remote.fetch(options?.returnFocus),
      blocked: noRemotes,
    }),
    build("newBranch", {
      perform: head ? dialog({ kind: "createBranch", from: head }) : () => {},
      blocked: head ? undefined : reason("noCommits"),
    }),
    build("newBranchFrom", { perform: () => showPalette("createBranch") }),
    build("checkoutBranch", { perform: () => showPalette("checkout") }),
    build("branchActions", { perform: () => showPalette("branch") }),
    build("tagActions", { perform: () => showPalette("tag") }),
    build("stashActions", { perform: () => showPalette("stash") }),
    build("stash", {
      perform: dialog({ kind: "stash" }),
      blocked: clean ? reason("clean") : undefined,
    }),
    build("popStash", {
      perform: newest ? write((id) => planStashPop(id, 0, newest.target)) : () => {},
      blocked: newest ? undefined : reason("noStashes"),
    }),
    build("mergeInto", {
      params: { current: headLabel(refs) },
      perform: () => showPalette("merge"),
    }),
    build("addRemote", { perform: dialog({ kind: "addRemote" }) }),
    build("commandPalette", { perform: () => showPalette() }),
    build("toggleCommandLog", { perform: toggleCommandLog }),
    commandPreview,
    build("openSettings", { perform: () => showSettings() }),
    build("startTutorial", { perform: () => void launchTutorial() }),
    build("refresh", {
      perform: () => {
        if (repoId === null) return;
        refreshRepository(repoId).then(
          (changed) => invalidateRepo(changed.repoId, changed),
          toastError,
        );
      },
      blocked: repoId === null ? reason("opening") : undefined,
    }),
    ...windowActions,
  ];
  if (refs?.operation === "merging") {
    actions.splice(
      actions.findIndex((a) => a.id === "mergeInto") + 1,
      0,
      build("commitMerge", {
        // The commit itself is the composer's: it holds the message.
        perform: () => {
          select(tab.id, WIP);
          focusComposer(tab.id);
        },
        blocked: conflictsLeft ? reason("conflictsLeft") : undefined,
        duringOperation: true,
      }),
      build("abortMerge", { perform: write(planMergeAbort), duringOperation: true }),
    );
  }
  if (refs?.operation === "rebasing") {
    let notReady: Reason | undefined;
    if (conflictsLeft) notReady = reason("conflictsLeft");
    else if (unstagedLeft) notReady = reason("unstagedChanges");
    actions.splice(
      actions.findIndex((a) => a.id === "mergeInto") + 1,
      0,
      build("continueRebase", {
        perform: write(planRebaseContinue, MOVES_HEAD),
        blocked: notReady,
        duringOperation: true,
      }),
      build("abortRebase", { perform: write(planRebaseAbort), duringOperation: true }),
    );
  }
  return actions;
}

/**
 * The sidebar's remote Actions: Add Remote… for the Remotes section, and Remove Remote for
 * one remote (its configuration and remote-tracking branches go; local branches stay).
 */
export function useRemoteActions(tab: RepoTab): {
  addRemote: RepoAction;
  forRemote(name: string): RepoAction[];
} {
  const { build, write, dialog } = useActionContext(tab);
  return {
    addRemote: build("addRemote", { perform: dialog({ kind: "addRemote" }) }),
    forRemote: (name) => [
      build("removeRemote", {
        params: { name },
        perform: write((id) => planRemoveRemote(id, name)),
      }),
    ],
  };
}

/**
 * The Actions for conflicted files (the Changes panel's conflict rows): Take Ours, Take
 * Theirs and Mark Resolved for any number of paths, each as one plan, and Open in
 * Mergetool for one path (it opens that file's Conflict View, which waits for the tool).
 * They run during the operation that stopped on the conflicts.
 */
export function useConflictActions(tab: RepoTab): {
  sides(paths: readonly string[]): RepoAction[];
  mergetool(path: string): RepoAction;
} {
  const { t } = useTranslation();
  const { build, write, toastError } = useActionContext(tab);
  const client = useQueryClient();
  const openDialog = useActionDialogs((s) => s.open);
  const config = useEffectiveMergetool(tab.repoId);
  let noTool: Reason | undefined;
  // Cancel can't stop the tool on Windows yet (the backend refuses it there too).
  if (isWindows()) noTool = reason("mergetoolWindows");
  else if (config.data === undefined) noTool = config.error ? undefined : reason("loading");
  else if (config.data.tool === null) noTool = reason("noMergetool");
  return {
    sides: (paths) => [
      build("takeOurs", {
        perform: write((id) => planTakeSide(id, [...paths], "ours")),
        duringOperation: true,
      }),
      build("takeTheirs", {
        perform: write((id) => planTakeSide(id, [...paths], "theirs")),
        duringOperation: true,
      }),
      build("markResolved", {
        // Files are staged as they are on disk: any still holding conflict markers (or,
        // past the check's bound, not read) are named first, and staged once agreed.
        perform: (options) => {
          const repoId = tab.repoId;
          if (repoId === null) return;
          const list = [...paths];
          const stage = write((id) => planMarkResolved(id, list));
          markersLeftIn(client, repoId, list).then((left) => {
            if (!shouldAsk(left)) return stage(options);
            const returnFocus = options?.returnFocus;
            openDialog({ kind: "markResolved", paths: list, left, returnFocus }, tab.id);
          }, toastError);
        },
        duringOperation: true,
      }),
    ],
    mergetool: (path) =>
      build("openMergetool", {
        params: { tool: config.data?.tool ?? t("actions.openMergetool.anyTool") },
        perform: () => openInMergetool(tab.id, path),
        blocked: noTool,
        duringOperation: true,
      }),
  };
}

/** An Action that needs no repository: never disabled, no git command. */
function useAppAction(): (id: ActionId, perform: () => void) => RepoAction {
  const { t } = useTranslation();
  return (id, perform) => {
    const { shortcut } = ACTION_SPECS[id];
    return {
      id,
      title: t(`actions.${id}.title`),
      description: t(`actions.${id}.description`),
      command: "",
      shortcut: shortcut && SHORTCUTS[shortcut],
      destructive: false,
      disabled: false,
      perform,
    };
  };
}

/**
 * Show Command Preview Before Running: a checked row that turns the setting on or off
 * (the only way back after "Don't show this again" until Settings exist), with a toast
 * saying which. Offered in every state.
 */
function useCommandPreviewAction(): RepoAction {
  const { t } = useTranslation();
  const app = useAppAction();
  const on = useSettings((s) => s.showCommandPreview);
  const setOn = useSettings((s) => s.setShowCommandPreview);
  const action = app("toggleCommandPreview", () => {
    setOn(!on);
    toast(t(on ? "actions.toggleCommandPreview.off" : "actions.toggleCommandPreview.on"), {
      kind: "success",
    });
  });
  return { ...action, checked: on };
}

/**
 * Open, Clone and New Repository…, and New Tab: offered in every state. New Tab only once
 * a Repository Tab is open (with none, the Welcome Screen is already showing).
 */
function useWindowActions(inRepoTab: boolean): RepoAction[] {
  const app = useAppAction();
  const openRepository = useOpenRepository();
  const openDialog = useRepoDialogs((s) => s.open);
  const hasTabs = useTabs((s) => s.tabs.length > 0);
  const actions = [
    app("openRepository", () => void openRepository()),
    app("cloneRepository", () => openDialog("clone")),
    app("newRepository", () => openDialog("init")),
  ];
  if (inRepoTab || hasTabs) actions.push(app("newTab", showNewTab));
  return actions;
}

/** Show or Hide Command Log: needs no repository, so the toolbar offers it on every tab. */
export function useCommandLogAction(): RepoAction {
  const app = useAppAction();
  const toggle = useCommandLog((s) => s.toggle);
  return app("toggleCommandLog", toggle);
}

/**
 * The Actions that need no repository: what the palette and the shortcuts offer with no
 * Repository Tab active (the Welcome Screen, or the New Tab).
 */
export function useAppActions(): RepoAction[] {
  const app = useAppAction();
  const windowActions = useWindowActions(false);
  const commandPreview = useCommandPreviewAction();
  const commandLog = useCommandLogAction();
  const showPalette = usePalette((s) => s.show);
  const showSettings = useSettingsDialog((s) => s.show);
  return [
    ...windowActions,
    app("commandPalette", () => showPalette()),
    commandLog,
    commandPreview,
    app("openSettings", () => showSettings()),
    app("startTutorial", () => void launchTutorial()),
  ];
}

/**
 * The Actions for one ref or commit, in a fixed order per kind: what its context menu
 * and More menu list.
 */
export function useTargetActions(tab: RepoTab, target: RefTarget): RepoAction[] {
  return useTargetActionsResolver(tab)(target);
}

/**
 * `useTargetActions` for any target, resolved on demand: for a list whose rows run an
 * Action (a double-click checkout) without each row subscribing to the repository state.
 */
export function useTargetActionsResolver(tab: RepoTab): (target: RefTarget) => RepoAction[] {
  const { refs, build, write, dialog } = useActionContext(tab);
  const current = headBranch(refs);
  const into = headLabel(refs);
  return (target) => targetActions(target, { refs, current, into, build, write, dialog });
}

interface TargetContext {
  refs: RefsSnapshot | undefined;
  /** HEAD's branch, `null` when detached or unborn. */
  current: string | null;
  /** What a merge goes into, for titles. */
  into: string;
  build: ActionContext["build"];
  write: ActionContext["write"];
  dialog: ActionContext["dialog"];
}

function targetActions(
  target: RefTarget,
  { refs, current, into, build, write, dialog }: TargetContext,
): RepoAction[] {
  const newBranchHere = build("newBranchHere", {
    perform: dialog({ kind: "createBranch", from: target }),
  });
  const newTagHere = build("newTagHere", { perform: dialog({ kind: "createTag", target }) });

  switch (target.kind) {
    case "local": {
      const { name } = target;
      const isCurrent = name === current;
      return [
        build("checkout", {
          params: { name },
          perform: write((id) => planCheckout(id, { kind: "local", name }), MOVES_HEAD),
          blocked: isCurrent ? reason("checkedOut", { name }) : undefined,
        }),
        build("merge", {
          params: { source: name, current: into },
          perform: write((id) => planMerge(id, `refs/heads/${name}`), mergeOf(name)),
          blocked: isCurrent ? reason("mergeSelf") : undefined,
        }),
        newBranchHere,
        newTagHere,
        build("renameBranch", {
          params: { name },
          perform: dialog({ kind: "renameBranch", name }),
        }),
        build("deleteBranch", {
          params: { name },
          perform: write((id) => planDeleteBranch(id, name)),
          blocked: isCurrent ? reason("deleteCurrent") : undefined,
        }),
      ];
    }
    case "remote": {
      const { fullName } = target;
      return [
        build("checkout", {
          params: { name: fullName },
          command: "checkoutRemote",
          perform: write((id) => planCheckout(id, { kind: "remote", fullName }), MOVES_HEAD),
        }),
        build("merge", {
          params: { source: fullName, current: into },
          perform: write((id) => planMerge(id, `refs/remotes/${fullName}`), mergeOf(fullName)),
        }),
        newBranchHere,
      ];
    }
    case "tag": {
      const { name } = target;
      return [
        build("checkoutDetached", {
          params: { name },
          perform: write(
            (id) => planCheckout(id, { kind: "detached", oid: `refs/tags/${name}` }),
            MOVES_HEAD,
          ),
        }),
        newBranchHere,
        build("deleteTag", { params: { name }, perform: write((id) => planDeleteTag(id, name)) }),
      ];
    }
    case "commit": {
      const short = target.id.slice(0, 7);
      const atHead = refs?.head.kind === "detached" && refs.head.target === target.id;
      return [
        build("checkoutDetached", {
          params: { name: short },
          perform: write(
            (id) => planCheckout(id, { kind: "detached", oid: target.id }),
            MOVES_HEAD,
          ),
          blocked: atHead ? reason("atHead") : undefined,
        }),
        newBranchHere,
        newTagHere,
      ];
    }
    case "stash": {
      const { index, id: stashId } = target;
      return [
        build("applyStash", { perform: write((id) => planStashApply(id, index, stashId)) }),
        build("popStash", {
          perform: write((id) => planStashPop(id, index, stashId)),
          noShortcut: index !== 0,
        }),
        build("dropStash", { perform: write((id) => planStashDrop(id, index, stashId)) }),
      ];
    }
  }
}
