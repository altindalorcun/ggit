import { ChevronRight } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog } from "../../design/primitives";
import type { CommandView } from "../../ipc/bindings/CommandView";
import { formatCommand } from "./commandText";
import styles from "./CommandPreviewDialog.module.css";

export interface CommandPreviewDialogProps {
  open: boolean;
  commands: readonly CommandView[];
  /** The plan is executing: Run shows progress and nothing can be pressed twice. */
  running: boolean;
  /** `dontShowAgain`: the user asked to skip the preview from now on. */
  onRun(dontShowAgain: boolean): void;
  onCancel(dontShowAgain: boolean): void;
}

/**
 * Command Preview: the exact `git …` lines a write is about to run, one per line in
 * monospace, with what is piped to git's stdin folded away underneath. Run holds the
 * initial focus (the user asked for this action; the preview only shows how), and is
 * disabled while the plan executes. Like a macOS suppression checkbox, "Don't show this
 * again" applies however the dialog is closed.
 */
export function CommandPreviewDialog({
  open,
  commands,
  running,
  onRun,
  onCancel,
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
      <ol className={styles.commands} aria-label={t("gitAction.commands")}>
        {commands.map((command, i) => (
          <li key={i} className={styles.command}>
            <code className={styles.line}>{formatCommand(command.args)}</code>
            {command.stdinPreview !== null && (
              <details className={styles.stdin}>
                <summary className={styles.stdinSummary}>
                  <ChevronRight
                    aria-hidden="true"
                    size={12}
                    strokeWidth={2.25}
                    className={styles.chevron}
                  />
                  {t("gitAction.stdin")}
                </summary>
                <pre className={styles.stdinText}>{command.stdinPreview}</pre>
              </details>
            )}
          </li>
        ))}
      </ol>
    </Dialog>
  );
}
