import { useId, useState } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../design/primitives";
import type { IpcError } from "../../ipc/errors";
import { displayOutput, escapeHidden } from "../actions/commandText";
import styles from "./RepoDialogs.module.css";

/** Clone Repository and New Repository: what `RepoDialogHost` gives each. */
export interface RepoDialogProps {
  /** False while it animates out after closing. */
  open: boolean;
  /** Opened from the New Tab: the new repository takes its place. */
  fromNewTab: boolean;
  /** New Repository: the folder it starts in, until another is chosen. */
  initialDir?: string;
  onClose(): void;
}

/**
 * A folder chosen with the native picker: its label, the path (or a placeholder), and
 * Choose… trailing. The path is shown as-is, hidden characters spelled out.
 */
export function FolderField({
  label,
  path,
  disabled,
  onChoose,
}: {
  label: string;
  path: string | null;
  disabled?: boolean;
  onChoose(): void;
}) {
  const { t } = useTranslation();
  const labelId = useId();
  return (
    <div className={styles.field}>
      <span id={labelId} className={styles.label}>
        {label}
      </span>
      <div className={styles.folder} data-disabled={disabled ? "" : undefined}>
        <span
          className={styles.path}
          data-empty={path === null ? "" : undefined}
          title={path ?? undefined}
        >
          {path === null ? t("welcome.folder.none") : escapeHidden(path)}
        </span>
        <Button size="sm" disabled={disabled} aria-describedby={labelId} onClick={onChoose}>
          {t("welcome.folder.choose")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Why a clone or init failed, said where the user is looking: the translated error, git's
 * own words behind Details (hidden and bidi characters spelled out), and any way forward.
 */
export function FailureNote({ failure, children }: { failure: IpcError; children?: ReactNode }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const details = failure.message.trim() === "" ? null : displayOutput(failure.message);
  return (
    <div role="alert" className={styles.failure}>
      <p className={styles.failureMessage}>{t(`gitAction.errors.${failure.kind}`)}</p>
      {(details !== null || children) && (
        <div className={styles.failureControls}>
          {details !== null && (
            <button
              type="button"
              className={styles.link}
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={() => setExpanded((v) => !v)}
            >
              {t("gitAction.details")}
            </button>
          )}
          {children}
        </div>
      )}
      {details !== null && (
        <pre id={detailsId} className={styles.details} hidden={!expanded}>
          {details}
        </pre>
      )}
    </div>
  );
}
