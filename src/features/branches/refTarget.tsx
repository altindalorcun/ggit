import { Cloud, GitBranch, GitCommitHorizontal, Tag } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { escapeHidden } from "../actions/commandText";
import type { RefTarget } from "../actions/registry";
import { useCommitDetail } from "../commit-detail/queries";
import styles from "./BranchDialogs.module.css";

const SHORT_ID = 7;

/**
 * What the backend resolves as a start point or tag target: the full ref name of a
 * branch or tag (so it can't be mistaken for another ref), or a commit id.
 */
export function targetRef(target: RefTarget): string {
  switch (target.kind) {
    case "local":
      return `refs/heads/${target.name}`;
    case "remote":
      return `refs/remotes/${target.fullName}`;
    case "tag":
      return `refs/tags/${target.name}`;
    case "commit":
    case "stash":
      return target.id;
  }
}

function refName(target: RefTarget): { icon: LucideIcon; name: string } | null {
  switch (target.kind) {
    case "local":
      return { icon: GitBranch, name: target.name };
    case "remote":
      return { icon: Cloud, name: target.fullName };
    case "tag":
      return { icon: Tag, name: target.name };
    case "commit":
    case "stash":
      return null;
  }
}

/**
 * Where a new branch starts or a tag points, labelled: a ref by its name, a commit by its
 * short id and subject (once loaded). Names are shown with hidden characters spelled out.
 */
export function TargetSummary({
  repoId,
  target,
  label,
}: {
  repoId: string | null;
  target: RefTarget;
  /** "Start point", "Points at" (translated). */
  label: string;
}) {
  const ref = refName(target);
  const commitId = ref === null && "id" in target ? target.id : null;
  const detail = useCommitDetail(repoId, commitId);
  const subject = detail.data?.message.split("\n", 1)[0] ?? "";

  let value;
  if (ref !== null) {
    const Icon = ref.icon;
    value = (
      <>
        <Icon aria-hidden="true" size={14} strokeWidth={1.75} className={styles.targetIcon} />
        <span className={styles.targetName}>{escapeHidden(ref.name)}</span>
      </>
    );
  } else {
    value = (
      <>
        <GitCommitHorizontal
          aria-hidden="true"
          size={14}
          strokeWidth={1.75}
          className={styles.targetIcon}
        />
        <code className={styles.sha}>{(commitId ?? "").slice(0, SHORT_ID)}</code>
        {subject !== "" && <span className={styles.targetName}>{escapeHidden(subject)}</span>}
      </>
    );
  }

  return (
    <p className={styles.target}>
      <span className={styles.targetLabel}>{label}</span>
      <span className={styles.targetValue}>{value}</span>
    </p>
  );
}
