import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { SHORTCUTS } from "../../app/shortcuts";
import type { RepoTab } from "../../app/store/tabs";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import {
  planCheckout,
  planDeleteBranch,
  planDeleteTag,
  planMerge,
  planMergeAbort,
  planStashApply,
  planStashDrop,
  planStashPop,
  refreshRepository,
} from "../../ipc/repo";
import { useCommandLog } from "../command-log/store";
import { useGitReady } from "../git/useGitReady";
import { usePalette } from "../palette/store";
import { invalidateRepo } from "../repo/invalidateRepo";
import { useRefs } from "../repo/useRefs";
import { describeCommand, escapeHidden } from "./commandText";
import type { WriteCommandKind } from "./commandText";
import { useActionDialogs } from "./dialogs";
import type { ActionDialog } from "./dialogs";
import { ACTION_SPECS } from "./registry";
import type { ActionId, RefTarget, RepoAction } from "./registry";
import { toastGitError, useGitAction } from "./useGitAction";

interface BuildOptions {
  perform(): void;
  /** Interpolation values for the title and description (escaped for display). */
  params?: Record<string, string>;
  /** Why this Action can't run here, beyond the shared write guards. */
  blocked?: string;
  /** Overrides the registry's command (e.g. a remote checkout). */
  command?: WriteCommandKind;
  /** Skips the "operation in progress" guard: only Abort Merge. */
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
function headLabel(refs: RefsSnapshot | undefined): string {
  if (refs?.head.kind === "detached") return refs.head.target.slice(0, 7);
  return refs?.head.name ?? "HEAD";
}

/** Why no git Action can start now, or `undefined` when they can. */
function writeBlock(
  t: TFunction,
  state: { repoId: string | null; ready: boolean; busy: boolean },
  refs: RefsSnapshot | undefined,
  duringOperation: boolean,
): string | undefined {
  if (state.repoId === null) return t("actions.reasons.opening");
  if (!state.ready) return t("actions.reasons.gitUnavailable");
  if (state.busy) return t("actions.reasons.busy");
  if (refs === undefined) return t("actions.reasons.loading");
  if (!duringOperation && refs.operation !== "none") {
    return t(`actions.reasons.operation.${refs.operation}`);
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
  const { run, busy } = useGitAction(repoId);
  const { ready } = useGitReady();
  const refs = useRefs(repoId).data;
  const openDialog = useActionDialogs((s) => s.open);
  const id = repoId ?? "";

  function build(actionId: ActionId, opts: BuildOptions): RepoAction {
    const spec = ACTION_SPECS[actionId];
    const params = Object.fromEntries(
      Object.entries(opts.params ?? {}).map(([k, v]) => [k, escapeHidden(v)]),
    );
    const guard = spec.git
      ? writeBlock(t, { repoId, ready, busy }, refs, opts.duringOperation ?? false)
      : undefined;
    const reason = guard ?? opts.blocked;
    const command = opts.command ?? spec.command;
    return {
      id: actionId,
      title: t(`actions.${actionId}.title`, params),
      description: t(`actions.${actionId}.description`, params),
      command: command === null ? "" : describeCommand(command),
      shortcut: spec.shortcut && !opts.noShortcut ? SHORTCUTS[spec.shortcut] : undefined,
      destructive: spec.destructive ?? false,
      disabled: reason !== undefined,
      disabledReason: reason,
      perform: () => {
        if (reason === undefined) opts.perform();
      },
    };
  }

  /** Plans and runs a write through `useGitAction` (Command Preview, Risky dialog, toasts). */
  const write = (makePlan: (repoId: string) => Promise<OpPlanView>) => () => {
    void run(() => makePlan(id));
  };
  const dialog = (d: ActionDialog) => () => openDialog(d, tab.id);

  return { t, refs, repoId, build, write, dialog };
}

/**
 * The repository-wide Actions of a tab, in registry order: what the toolbar, the palette
 * and the shortcuts run. Abort Merge is listed only while a merge is in progress.
 */
export function useRepoActions(tab: RepoTab): RepoAction[] {
  const { t, refs, repoId, build, write, dialog } = useActionContext(tab);
  const toggleCommandLog = useCommandLog((s) => s.toggle);
  const showPalette = usePalette((s) => s.show);
  const head = refs ? headTarget(refs) : null;
  const newest = refs?.stashes[0];

  const actions = [
    build("newBranch", {
      perform: head ? dialog({ kind: "createBranch", from: head }) : () => {},
      blocked: head ? undefined : t("actions.reasons.noCommits"),
    }),
    build("stash", { perform: dialog({ kind: "stash" }) }),
    build("popStash", {
      perform: newest ? write((id) => planStashPop(id, 0, newest.target)) : () => {},
      blocked: newest ? undefined : t("actions.reasons.noStashes"),
    }),
    build("mergeInto", {
      params: { current: headLabel(refs) },
      perform: () => showPalette("merge"),
    }),
    build("commandPalette", { perform: () => showPalette() }),
    build("toggleCommandLog", { perform: toggleCommandLog }),
    build("refresh", {
      perform: () => {
        if (repoId === null) return;
        refreshRepository(repoId).then(
          (changed) => invalidateRepo(changed.repoId, changed),
          (e: unknown) => toastGitError(e, t),
        );
      },
      blocked: repoId === null ? t("actions.reasons.opening") : undefined,
    }),
  ];
  if (refs?.operation === "merging") {
    actions.splice(
      4,
      0,
      build("abortMerge", { perform: write(planMergeAbort), duringOperation: true }),
    );
  }
  return actions;
}

/**
 * The Actions for one ref or commit, in a fixed order per kind: what its context menu
 * and More menu list.
 */
export function useTargetActions(tab: RepoTab, target: RefTarget): RepoAction[] {
  const { t, refs, build, write, dialog } = useActionContext(tab);
  const current = headBranch(refs);
  const into = headLabel(refs);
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
          perform: write((id) => planCheckout(id, { kind: "local", name })),
          blocked: isCurrent ? t("actions.reasons.checkedOut", { name }) : undefined,
        }),
        build("merge", {
          params: { source: name, current: into },
          perform: write((id) => planMerge(id, `refs/heads/${name}`)),
          blocked: isCurrent ? t("actions.reasons.mergeSelf") : undefined,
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
          blocked: isCurrent ? t("actions.reasons.deleteCurrent") : undefined,
        }),
      ];
    }
    case "remote": {
      const { fullName } = target;
      return [
        build("checkout", {
          params: { name: fullName },
          command: "checkoutRemote",
          perform: write((id) => planCheckout(id, { kind: "remote", fullName })),
        }),
        build("merge", {
          params: { source: fullName, current: into },
          perform: write((id) => planMerge(id, `refs/remotes/${fullName}`)),
        }),
        newBranchHere,
      ];
    }
    case "tag": {
      const { name } = target;
      return [
        build("checkoutDetached", {
          params: { name },
          perform: write((id) => planCheckout(id, { kind: "detached", oid: `refs/tags/${name}` })),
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
          perform: write((id) => planCheckout(id, { kind: "detached", oid: target.id })),
          blocked: atHead ? t("actions.reasons.atHead") : undefined,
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
