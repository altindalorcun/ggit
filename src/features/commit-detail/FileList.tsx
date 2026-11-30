import { useId } from "react";
import { useTranslation } from "react-i18next";
import { FileList, FilePath, FileStatusIcon } from "../../design/FileList";
import type { FileChangeKind } from "../../design/FileList";
import type { ChangedFile } from "../../ipc/bindings/ChangedFile";
import styles from "./FileList.module.css";

/** Status glyph with its translated name (commit and working-copy kinds alike). */
export function StatusIcon({ status }: { status: FileChangeKind }) {
  const { t } = useTranslation();
  return <FileStatusIcon status={status} label={t(`detail.status.${status}`)} />;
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

const fileKey = (file: ChangedFile) => file.path;

export interface CommitFilesProps {
  files: readonly ChangedFile[];
  /** Path whose diff is open, if any. */
  activePath: string | null;
  onOpen(path: string): void;
  /** The scrolling region the list sits in (for virtualizing long lists). */
  scrollElement?: HTMLElement;
}

/** A commit's changed files with status and line counts; choosing one opens its diff. */
export function CommitFiles({ files, activePath, onOpen, scrollElement }: CommitFilesProps) {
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
        <FileList
          items={files}
          getKey={fileKey}
          label={title}
          scrollElement={scrollElement}
          isCurrent={(file) => file.path === activePath}
          onRowClick={(file) => onOpen(file.path)}
          renderRow={(file) => (
            <>
              <StatusIcon status={file.status} />{" "}
              <FilePath
                path={file.path}
                note={file.oldPath ? t("detail.renamedFrom", { path: file.oldPath }) : undefined}
              />{" "}
              <ChangeCounts file={file} />
            </>
          )}
        />
      )}
    </section>
  );
}
