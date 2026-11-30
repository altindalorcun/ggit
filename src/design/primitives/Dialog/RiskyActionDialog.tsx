import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { Button } from "../Button";
import { Dialog } from "./Dialog";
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
}

/**
 * Confirmation for destructive or hard-to-undo git operations. Cancel holds the
 * initial focus (so a stray Enter is safe), the scrim does not dismiss, Esc
 * cancels, and confirm fires at most once per opening.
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
        if (!next) onCancel();
      }}
      role="alertdialog"
      title={title}
      description={consequence}
      initialFocusRef={cancelRef}
      actions={
        <>
          <Button ref={cancelRef} variant="secondary" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button variant="danger" onClick={confirm}>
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
