import { ChevronRight, X } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useTabs } from "../../app/store/tabs";
import { Button, IconButton } from "../../design/primitives";
import type { CommandLogEntry } from "../../ipc/bindings/CommandLogEntry";
import { formatCommand } from "../actions/commandText";
import { useCommandLog } from "./store";
import styles from "./CommandLogPanel.module.css";

/** Within this many px of the bottom counts as "at the bottom" for auto-scroll. */
const STICK_THRESHOLD_PX = 8;

function formatDuration(ms: number, language: string): string {
  const seconds = ms >= 1000;
  return new Intl.NumberFormat(language, {
    style: "unit",
    unit: seconds ? "second" : "millisecond",
    unitDisplay: "narrow",
    maximumFractionDigits: seconds ? 1 : 0,
  }).format(seconds ? ms / 1000 : ms);
}

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function Row({ entry, repoName }: { entry: CommandLogEntry; repoName?: string }) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  // A spawn failure (no exit code) is a failure too.
  const failed = entry.exitCode !== 0;
  const truncatedMarker = (
    <span className={styles.truncated} title={t("commandLog.truncatedHint")}>
      {t("commandLog.truncated")}
    </span>
  );
  // Quoted and escaped like the Command Preview: hidden characters never show raw.
  const command = formatCommand(entry.args);
  const exitCode = entry.exitCode === null ? "—" : String(entry.exitCode);

  return (
    <li className={styles.item}>
      <button
        type="button"
        className={styles.row}
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => setExpanded((v) => !v)}
      >
        <ChevronRight aria-hidden="true" size={12} strokeWidth={2} className={styles.chevron} />
        <span className={styles.command}>{command}</span>
        {repoName && <span className={styles.repoName}>{repoName}</span>}
        <span
          className={styles.badge}
          data-status={failed ? "failed" : "succeeded"}
          title={`${t("commandLog.exitCode")}: ${exitCode}`}
        >
          {failed ? t("commandLog.failed") : t("commandLog.succeeded")}
        </span>
        <span className={styles.duration}>{formatDuration(entry.durationMs, i18n.language)}</span>
      </button>
      {expanded && (
        <div id={detailsId} className={styles.details}>
          <dl className={styles.meta}>
            <div>
              <dt>{t("commandLog.exitCode")}</dt>
              <dd>{exitCode}</dd>
            </div>
            <div>
              <dt>{t("commandLog.directory")}</dt>
              <dd className={styles.cwd}>{entry.cwd}</dd>
            </div>
          </dl>
          {entry.stdout === "" && entry.stderr === "" && (
            <p className={styles.noOutput}>{t("commandLog.noOutput")}</p>
          )}
          {entry.stdout !== "" && (
            <figure className={styles.stream}>
              <figcaption className={styles.streamLabel}>
                {t("commandLog.stdout")}
                {entry.stdoutTruncated && truncatedMarker}
              </figcaption>
              <pre className={styles.output}>{entry.stdout}</pre>
            </figure>
          )}
          {entry.stderr !== "" && (
            <figure className={styles.stream}>
              <figcaption className={styles.streamLabel} data-failed={failed || undefined}>
                {t("commandLog.stderr")}
                {entry.stderrTruncated && truncatedMarker}
              </figcaption>
              <pre className={styles.output}>{entry.stderr}</pre>
            </figure>
          )}
        </div>
      )}
    </li>
  );
}

export interface CommandLogPanelProps {
  id?: string;
}

/** The Command Log: every git command ggit ran, oldest first, newest at the bottom. */
export function CommandLogPanel({ id }: CommandLogPanelProps) {
  const { t } = useTranslation();
  const allEntries = useCommandLog((s) => s.entries);
  const showAll = useCommandLog((s) => s.showAll);
  const toggleShowAll = useCommandLog((s) => s.toggleShowAll);
  const tabs = useTabs((s) => s.tabs);
  const activeRepoId = useTabs((s) => s.tabs.find((tab) => tab.id === s.activeId)?.repoId ?? null);
  // Without an active repository (Welcome screen) there is nothing to filter by: show all.
  const all = showAll || activeRepoId === null;
  const entries = useMemo(
    () => (all ? allEntries : allEntries.filter((e) => e.repoId === activeRepoId)),
    [all, allEntries, activeRepoId],
  );
  const clear = useCommandLog((s) => s.clear);
  const toggle = useCommandLog((s) => s.toggle);
  const titleId = useId();
  const listRef = useRef<HTMLOListElement>(null);
  const stickToBottom = useRef(true);

  // Follow new output only while the user is already at the bottom.
  useLayoutEffect(() => {
    // After Clear the list unmounts, so its scroll position no longer matters.
    if (entries.length === 0) stickToBottom.current = true;
    const list = listRef.current;
    if (list && stickToBottom.current) list.scrollTop = list.scrollHeight;
  }, [entries]);

  function onScroll() {
    const list = listRef.current;
    if (!list) return;
    stickToBottom.current =
      list.scrollHeight - list.scrollTop - list.clientHeight <= STICK_THRESHOLD_PX;
  }

  return (
    <section id={id} aria-labelledby={titleId} className={styles.panel}>
      <div className={styles.header}>
        <h2 id={titleId} className={styles.title}>
          {t("commandLog.title")}
        </h2>
        <div className={styles.actions}>
          <label className={styles.allToggle}>
            <input type="checkbox" checked={showAll} onChange={toggleShowAll} />
            {t("commandLog.allRepositories")}
          </label>
          <Button size="sm" variant="ghost" disabled={allEntries.length === 0} onClick={clear}>
            {t("commandLog.clear")}
          </Button>
          <IconButton
            icon={X}
            size="sm"
            label={t("common.close")}
            shortcut="Mod+J"
            onClick={toggle}
          />
        </div>
      </div>
      {entries.length === 0 ? (
        <p className={styles.empty}>
          {allEntries.length === 0 ? t("commandLog.empty") : t("commandLog.emptyForRepo")}
        </p>
      ) : (
        <ol
          ref={listRef}
          className={styles.list}
          aria-label={t("commandLog.entries")}
          onScroll={onScroll}
        >
          {entries.map((entry) => (
            <Row
              key={entry.id}
              entry={entry}
              repoName={
                showAll && entry.repoId !== null
                  ? (tabs.find((tab) => tab.repoId === entry.repoId)?.name ?? basename(entry.cwd))
                  : undefined
              }
            />
          ))}
        </ol>
      )}
    </section>
  );
}
