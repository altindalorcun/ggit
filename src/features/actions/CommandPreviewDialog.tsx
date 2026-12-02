import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog } from "../../design/primitives";
import type { ReturnFocus } from "../../design/primitives";
import type { CommandView } from "../../ipc/bindings/CommandView";
import { CommandList } from "./CommandList";
import styles from "./CommandPreviewDialog.module.css";

export interface CommandPreviewDialogProps {
  open: boolean;
  commands: readonly CommandView[];
  /** The plan is executing: Run shows progress and nothing can be pressed twice. */
  running: boolean;
  /** `dontShowAgain`: the user asked to skip the preview from now on. */
  onRun(dontShowAgain: boolean): void;
  onCancel(dontShowAgain: boolean): void;
  /** Where focus goes once closed (see `Dialog`). */
  returnFocus?: ReturnFocus;
}

/**
 * Command Preview: the exact `git …` lines a write is about to run (`CommandList`,
 * collapsed for a long plan). Run holds the initial focus (the user asked for this
 * action; the preview only shows how), and is disabled while the plan executes. Like a
 * macOS suppression checkbox, "Don't show this again" applies however the dialog is
 * closed.
 */
export function CommandPreviewDialog({
  open,
  commands,
  running,
  onRun,
  onCancel,
  returnFocus,
}: CommandPreviewDialogProps) {
  const { t } = useTranslation();
  const runRef = useRef<HTMLButtonElement>(null);
  const [dontShowAgain, setDontShowAgain] = useState(false);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !running) onCancel(dontShowAgain);
      }}
      title={t("gitAction.previewTitle", { count: commands.length })}
      initialFocusRef={runRef}
      returnFocus={returnFocus}
      actions={
        <>
          <label className={styles.suppress}>
            <input
              type="checkbox"
              checked={dontShowAgain}
              disabled={running}
              onChange={(e) => setDontShowAgain(e.currentTarget.checked)}
            />
            {t("gitAction.dontShowAgain")}
          </label>
          <Button variant="secondary" disabled={running} onClick={() => onCancel(dontShowAgain)}>
            {t("common.cancel")}
          </Button>
          <Button
            ref={runRef}
            variant="primary"
            loading={running}
            onClick={() => {
              if (!running) onRun(dontShowAgain);
            }}
          >
            {t("gitAction.run")}
          </Button>
        </>
      }
    >
      <CommandList commands={commands} />
    </Dialog>
  );
}
