import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { Button } from "../Button";
import { Dialog } from "./Dialog";
import type { ReturnFocus } from "./Dialog";
import styles from "./Dialog.module.css";

export interface RiskyActionDialogProps {
  open: boolean;
  title: string;
  /** Plain-language description of what will be lost or changed. */
  consequence: string;
  /** The exact git command that will run. */
  command?: string;
  /** Richer command display (e.g. a collapsible list), shown after `command`. */
  children?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** The confirmed action is running: confirm shows progress, and nothing closes the dialog. */
  running?: boolean;
  /** Where focus goes once closed (see `Dialog`). */
  returnFocus?: ReturnFocus;
}

/**
 * Confirmation for destructive or hard-to-undo git operations. Cancel holds the
 * initial focus (so a stray Enter is safe), the scrim does not dismiss, Esc
 * cancels, and confirm fires at most once per opening. While the confirmed action
 * runs it stays up, showing progress, and can't be cancelled.
 */
export function RiskyActionDialog({
  open,
  title,
  consequence,
  command,
  children,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
  running = false,
  returnFocus,
}: RiskyActionDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmedRef = useRef(false);

  useEffect(() => {
    if (open) confirmedRef.current = false;
  }, [open]);

  const confirm = () => {
    if (confirmedRef.current) return;
    confirmedRef.current = true;
    onConfirm();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !running) onCancel();
      }}
      role="alertdialog"
      returnFocus={returnFocus}
      title={title}
      description={consequence}
      initialFocusRef={cancelRef}
      actions={
        <>
          <Button ref={cancelRef} variant="secondary" disabled={running} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button variant="danger" loading={running} onClick={confirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {command && <code className={styles.command}>{command}</code>}
      {children}
    </Dialog>
  );
}
