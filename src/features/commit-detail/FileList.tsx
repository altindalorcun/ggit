import clsx from "clsx";
import { FileMinus, FilePen, FilePlus, FileSymlink, FileType } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { ChangedFile } from "../../ipc/bindings/ChangedFile";
import type { FileStatus } from "../../ipc/bindings/FileStatus";
import { splitPath } from "./format";
import styles from "./FileList.module.css";

const STATUS_ICON: Record<FileStatus, LucideIcon> = {
  added: FilePlus,
  modified: FilePen,
  deleted: FileMinus,
  renamed: FileSymlink,
  typechange: FileType,
};

export function StatusIcon({ status }: { status: FileStatus }) {
  const { t } = useTranslation();
  const Icon = STATUS_ICON[status];
  return (
    <span
      role="img"
      aria-label={t(`detail.status.${status}`)}
      className={styles.status}
      data-status={status}
    >
      <Icon aria-hidden="true" size={14} strokeWidth={1.75} />
    </span>
  );
}

/** "+12 −3", or "binary" / "too large" when there are no meaningful line counts. */
export function ChangeCounts({ file }: { file: ChangedFile }) {
  const { t } = useTranslation();
  if (file.tooLarge) return <span className={styles.note}>{t("detail.tooLarge")}</span>;
  if (file.binary) return <span className={styles.note}>{t("detail.binary")}</span>;
  return (
    <span className={styles.counts}>
      <span className={styles.add}>+{file.additions}</span>
      <span className={styles.del}>−{file.deletions}</span>
    </span>
  );
}

export interface FileListProps {
  files: readonly ChangedFile[];
  /** Path whose diff is open, if any. */
  activePath: string | null;
  onOpen(path: string): void;
}

/** A commit's changed files with status and line counts; choosing one opens its diff. */
export function FileList({ files, activePath, onOpen }: FileListProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const additions = files.reduce((n, f) => n + f.additions, 0);
  const deletions = files.reduce((n, f) => n + f.deletions, 0);
  const title = t("detail.files", { count: files.length });

  return (
    <section className={styles.files} aria-labelledby={headingId}>
      <div className={styles.heading}>
        <h3 id={headingId} className={styles.title}>
          {title}
        </h3>
        {files.length > 0 && (
          <span className={styles.counts}>
            <span className={styles.add}>+{additions}</span>
            <span className={styles.del}>−{deletions}</span>
          </span>
        )}
      </div>
      {files.length === 0 ? (
        <p className={styles.empty}>{t("detail.noFiles")}</p>
      ) : (
        <ul className={styles.list} aria-label={title}>
          {files.map((file) => {
            const { dir, name } = splitPath(file.path);
            const active = file.path === activePath;
            return (
              <li key={file.path}>
                <button
                  type="button"
                  className={clsx(styles.row)}
                  aria-current={active ? "true" : undefined}
                  onClick={() => onOpen(file.path)}
                >
                  <StatusIcon status={file.status} />
                  <span className={styles.path}>
                    <span className={styles.name}>{name}</span>
                    {dir && <span className={styles.dir}>{dir.replace(/\/$/, "")}</span>}
                    {file.oldPath && (
                      <span className={styles.from}>
                        {t("detail.renamedFrom", { path: file.oldPath })}
                      </span>
                    )}
                  </span>
                  <ChangeCounts file={file} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
