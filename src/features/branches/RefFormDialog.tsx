import { useId } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog, Tooltip } from "../../design/primitives";
import styles from "./BranchDialogs.module.css";

export interface RefFormDialogProps {
  open: boolean;
  onClose(): void;
  title: string;
  description?: string;
  submitLabel: string;
  /** The submit button's tooltip: what it does, and the git command it runs. */
  submitHint: string;
  command: string;
  /** False while the name is unchecked, invalid or taken: Submit and Enter do nothing. */
  canSubmit: boolean;
  onSubmit(): void;
  /** The fields. */
  children: ReactNode;
}

/**
 * The frame of the branch and tag dialogs: a form whose fields Enter submits, Cancel and
 * the primary action trailing (macOS order), the primary disabled until it can run.
 */
export function RefFormDialog({
  open,
  onClose,
  title,
  description,
  submitLabel,
  submitHint,
  command,
  canSubmit,
  onSubmit,
  children,
}: RefFormDialogProps) {
  const { t } = useTranslation();
  const formId = useId();

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={title}
      description={description}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Tooltip content={submitHint} command={command} side="top">
            <Button variant="primary" type="submit" form={formId} disabled={!canSubmit}>
              {submitLabel}
            </Button>
          </Tooltip>
        </>
      }
    >
      <form
        id={formId}
        className={styles.form}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) onSubmit();
        }}
      >
        {children}
      </form>
    </Dialog>
  );
}
