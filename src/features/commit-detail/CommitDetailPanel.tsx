import { Copy, GitCommitHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import { Button, IconButton, toast } from "../../design/primitives";
import type { CommitDetail } from "../../ipc/bindings/CommitDetail";
import { toIpcError } from "../../ipc/errors";
import { formatAbsoluteDate } from "../graph/formatDate";
import { useSelectedCommit, useSelection } from "../graph/selection";
import { useDiffView } from "./diffStore";
import { FileList } from "./FileList";
import { avatarColorIndex, initials, splitMessage } from "./format";
import { useCommitDetail } from "./queries";
import styles from "./CommitDetailPanel.module.css";

const SHORT_SHA = 7;

function Avatar({ name, email }: { name: string; email: string }) {
  return (
    <span
      className={styles.avatar}
      style={{ background: `var(--lane-${avatarColorIndex(email)})` }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

function isoDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString();
}

function DetailSkeleton() {
  const { t } = useTranslation();
  return (
    <div className={styles.skeletonWrap}>
      <span role="status" className={styles.srOnly}>
        {t("detail.loading")}
      </span>
      <div aria-hidden="true">
        <span className={styles.skeleton} style={{ width: "78%", height: 12 }} />
        <span className={styles.skeleton} style={{ width: "92%" }} />
        <span className={styles.skeleton} style={{ width: "64%" }} />
        <div className={styles.skeletonAuthor}>
          <span className={styles.skeletonAvatar} />
          <span className={styles.skeleton} style={{ width: "40%" }} />
        </div>
        {[72, 55, 81, 47].map((w) => (
          <span key={w} className={styles.skeleton} style={{ width: `${w}%` }} />
        ))}
      </div>
    </div>
  );
}

function CommitBody({ tab, detail }: { tab: RepoTab; detail: CommitDetail }) {
  const { t, i18n } = useTranslation();
  const select = useSelection((s) => s.select);
  const openDiff = useDiffView((s) => s.openDiff);
  const open = useDiffView((s) => s.open);
  const { summary, body } = splitMessage(detail.message);
  const committerDiffers =
    detail.committerName !== detail.authorName || detail.committerEmail !== detail.authorEmail;

  async function copySha() {
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(detail.id);
      toast(t("common.copied"), { kind: "success" });
    } catch {
      toast(t("detail.copyFailed"), { kind: "error" });
    }
  }

  const activePath =
    open && open.tabId === tab.id && open.commitId === detail.id ? open.path : null;

  return (
    <article className={styles.commit}>
      <header className={styles.message}>
        <h2 className={styles.summary}>{summary}</h2>
        {/* Exactly as committed: trailers, code and hand-made line breaks are meaningful */}
        {body && <p className={styles.body}>{body}</p>}
      </header>

      <div className={styles.author}>
        <Avatar name={detail.authorName} email={detail.authorEmail} />
        <div className={styles.authorText}>
          <span className={styles.authorName}>{detail.authorName}</span>
          <span className={styles.authorEmail}>{detail.authorEmail}</span>
        </div>
      </div>

      <dl className={styles.facts}>
        <dt>{t("detail.authored")}</dt>
        <dd>
          <time dateTime={isoDate(detail.authorTime)}>
            {formatAbsoluteDate(detail.authorTime, i18n.language)}
          </time>
          {committerDiffers && (
            <span className={styles.committer}>
              {t("detail.committedBy", { name: detail.committerName })}
            </span>
          )}
        </dd>

        <dt>{t("detail.sha")}</dt>
        <dd className={styles.shaRow}>
          <code className={styles.sha}>{detail.id}</code>
          <IconButton icon={Copy} size="sm" label={t("detail.copySha")} onClick={copySha} />
        </dd>

        {detail.parents.length > 0 && (
          <>
            <dt>{t("detail.parents", { count: detail.parents.length })}</dt>
            <dd className={styles.parents}>
              {detail.parents.map((parent) => {
                const short = parent.slice(0, SHORT_SHA);
                return (
                  <button
                    key={parent}
                    type="button"
                    className={styles.parent}
                    aria-label={t("detail.selectParent", { sha: short })}
                    onClick={() => select(tab.id, parent)}
                  >
                    {short}
                  </button>
                );
              })}
            </dd>
          </>
        )}
      </dl>

      <FileList
        files={detail.files}
        activePath={activePath}
        onOpen={(path) => openDiff({ tabId: tab.id, commitId: detail.id, path })}
      />
    </article>
  );
}

export interface CommitDetailPanelProps {
  tab: RepoTab;
}

/** The selected commit of a Repository Tab: message, author, SHA, parents and files. */
export function CommitDetailPanel({ tab }: CommitDetailPanelProps) {
  const { t } = useTranslation();
  const selectedId = useSelectedCommit(tab.id);
  const query = useCommitDetail(tab.repoId, selectedId);

  if (selectedId === null) {
    return (
      <div className={styles.state}>
        <GitCommitHorizontal className={styles.stateIcon} aria-hidden="true" strokeWidth={1.5} />
        <p className={styles.stateTitle}>{t("detail.empty")}</p>
        <p className={styles.stateHint}>{t("detail.emptyHint")}</p>
      </div>
    );
  }

  if (query.error) {
    return (
      <div className={styles.state} role="alert">
        <p className={styles.stateHint}>
          {t("detail.loadFailed", { message: toIpcError(query.error).message })}
        </p>
        <Button size="sm" onClick={() => void query.refetch()}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }

  if (!query.data) return <DetailSkeleton />;
  return <CommitBody tab={tab} detail={query.data} />;
}
