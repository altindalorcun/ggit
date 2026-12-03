import i18next from "i18next";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { RiskyActionDialog } from "../../design/primitives";
import type { RiskyConsequence } from "../../ipc/bindings/RiskyConsequence";
import { useSettings } from "../settings/store";
import { CommandList } from "./CommandList";
import { escapeHidden, formatCount } from "./commandText";
import { CommandPreviewDialog } from "./CommandPreviewDialog";
import { useGitActionStore } from "./useGitAction";
import type { PendingAction } from "./useGitAction";

/** Most file names a consequence spells out; the rest are counted. */
const MAX_NAMED_FILES = 10;

/** `a, b, c`, or the first names and "and N more files" for a long list. */
function fileList(files: readonly string[], t: TFunction): string {
  const named = files.slice(0, MAX_NAMED_FILES).map(escapeHidden).join(", ");
  const rest = files.length - MAX_NAMED_FILES;
  return rest > 0 ? t("gitAction.andMoreFiles", { files: named, count: rest }) : named;
}

/**
 * Exactly what a Risky Action loses, in plain language. Names from the repository are
 * shown with hidden and bidi characters spelled out (`escapeHidden`).
 */
export function describeConsequence(risky: RiskyConsequence, t: TFunction): string {
  const locale = i18next.language;
  switch (risky.kind) {
    case "discardHunk":
      return t("gitAction.discardHunk", { count: risky.lines, path: escapeHidden(risky.path) });
    case "deleteBranch":
      return t("gitAction.deleteBranch", {
        count: risky.uniqueCommits,
        shown: formatCount(risky.uniqueCommits, locale),
        name: escapeHidden(risky.name),
      });
    case "leaveCommits":
      return t("gitAction.leaveCommits", {
        count: risky.count,
        shown: formatCount(risky.count, locale),
        head: escapeHidden(risky.head),
      });
    case "dropStash":
      return t("gitAction.dropStash", {
        count: risky.files,
        message: escapeHidden(risky.message),
      });
    case "abortMerge":
      return risky.conflicted > 0
        ? t("gitAction.abortMergeConflicted", {
            count: risky.changed,
            conflicted: risky.conflicted,
          })
        : t("gitAction.abortMerge", { count: risky.changed });
    case "overwriteRemote":
      return t("gitAction.overwriteRemote", {
        count: risky.commits,
        shown: formatCount(risky.commits, locale),
        remote: escapeHidden(risky.remote),
        branch: escapeHidden(risky.branch),
      });
    case "abortRebase":
      return risky.conflicted > 0
        ? t("gitAction.abortRebaseConflicted", {
            count: risky.changed,
            conflicted: risky.conflicted,
          })
        : t("gitAction.abortRebase", { count: risky.changed });
    case "discardChanges":
      break;
  }
  const parts: string[] = [];
  if (risky.delete.length > 0) {
    parts.push(t("gitAction.deleteFiles", { files: fileList(risky.delete, t) }));
  }
  if (risky.revert.length > 0) {
    parts.push(t("gitAction.revertFiles", { files: fileList(risky.revert, t) }));
  }
  return parts.join(" ");
}

/** The Risky Action dialog's title and confirm label: they name what is being done. */
export function riskyCopy(
  risky: RiskyConsequence,
  t: TFunction,
): { title: string; confirm: string } {
  const kind = risky.kind === "discardHunk" ? "discardChanges" : risky.kind;
  const name = risky.kind === "deleteBranch" ? escapeHidden(risky.name) : "";
  return {
    title: t(`gitAction.risky.${kind}.title`, { name }),
    confirm: t(`gitAction.risky.${kind}.confirm`),
  };
}

/**
 * Shows the dialog for the action `useGitAction` is waiting on: the Risky Action dialog
 * for a destructive plan, else the Command Preview. Either stays up, showing progress,
 * while the plan runs, and closes once the action settles, giving focus to where the
 * action's `returnFocus` says (else back to where it was). Mount once near the app root.
 */
export function GitActionHost() {
  const { t } = useTranslation();
  const pending = useGitActionStore((s) => s.pending);
  const setShowCommandPreview = useSettings((s) => s.setShowCommandPreview);
  // The last action stays rendered while its dialog animates out.
  const [shown, setShown] = useState<PendingAction | null>(pending);
  const [running, setRunning] = useState(false);
  if (pending !== null && pending !== shown) {
    setShown(pending);
    setRunning(false);
  }

  const open = pending !== null && pending === shown;
  const plan = shown?.plan;
  const risky = plan?.risky ?? null;
  const commands = plan?.commands ?? [];
  const copy = risky ? riskyCopy(risky, t) : null;

  // The resolver names where focus goes once the write ran; a cancelled dialog gives focus
  // back to the element that opened it.
  const returnFocus = running ? shown?.returnFocus : undefined;

  function start(action: PendingAction) {
    setRunning(true);
    void action.run();
  }

  function suppressPreview(dontShowAgain: boolean) {
    if (dontShowAgain) setShowCommandPreview(false);
  }

  return (
    <>
      <RiskyActionDialog
        open={open && risky !== null}
        running={running}
        returnFocus={returnFocus}
        title={copy?.title ?? ""}
        consequence={risky ? describeConsequence(risky, t) : ""}
        confirmLabel={copy?.confirm ?? ""}
        cancelLabel={t("common.cancel")}
        onConfirm={() => {
          if (shown) start(shown);
        }}
        onCancel={() => shown?.cancel()}
      >
        <CommandList commands={commands} />
      </RiskyActionDialog>
      <CommandPreviewDialog
        key={plan?.planId}
        open={open && risky === null}
        commands={commands}
        running={running}
        returnFocus={returnFocus}
        onRun={(dontShowAgain) => {
          suppressPreview(dontShowAgain);
          if (shown) start(shown);
        }}
        onCancel={(dontShowAgain) => {
          suppressPreview(dontShowAgain);
          shown?.cancel();
        }}
      />
    </>
  );
}
