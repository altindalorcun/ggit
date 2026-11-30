import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { RiskyActionDialog } from "../../design/primitives";
import type { RiskyConsequence } from "../../ipc/bindings/RiskyConsequence";
import { useSettings } from "../settings/store";
import { CommandPreviewDialog } from "./CommandPreviewDialog";
import { formatCommand } from "./commandText";
import { useGitActionStore } from "./useGitAction";
import type { PendingAction } from "./useGitAction";

/** Exactly what a Risky Action loses, in plain language. */
export function describeConsequence(risky: RiskyConsequence, t: TFunction): string {
  if (risky.kind === "discardHunk") {
    return t("gitAction.discardHunk", { count: risky.lines, path: risky.path });
  }
  const parts: string[] = [];
  if (risky.delete.length > 0) {
    parts.push(t("gitAction.deleteFiles", { files: risky.delete.join(", ") }));
  }
  if (risky.revert.length > 0) {
    parts.push(t("gitAction.revertFiles", { files: risky.revert.join(", ") }));
  }
  return parts.join(" ");
}

/**
 * Shows the dialog for the action `useGitAction` is waiting on: the Risky Action dialog
 * for a destructive plan, else the Command Preview. Mount once near the app root.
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
        open={open && risky !== null && !running}
        title={t("gitAction.discardTitle")}
        consequence={risky ? describeConsequence(risky, t) : ""}
        command={commands.map((c) => formatCommand(c.args)).join("\n")}
        confirmLabel={t("gitAction.discard")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => {
          if (shown) start(shown);
        }}
        onCancel={() => shown?.cancel()}
      />
      <CommandPreviewDialog
        key={plan?.planId}
        open={open && risky === null}
        commands={commands}
        running={running}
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
