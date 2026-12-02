import { CircleCheck, Minus, Plus, RotateCw, Undo2 } from "lucide-react";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import { FileList, FilePath } from "../../design/FileList";
import type { FileListHandle } from "../../design/FileList";
import { isMac } from "../../design/platform";
import { Button, IconButton } from "../../design/primitives";
import type { ReturnFocus } from "../../design/primitives";
import type { DiffSide } from "../../ipc/bindings/DiffSide";
import type { StatusEntry } from "../../ipc/bindings/StatusEntry";
import type { WorkingStatus } from "../../ipc/bindings/WorkingStatus";
import { toIpcError } from "../../ipc/errors";
import { planDiscard, planStage, planUnstage, refreshRepository } from "../../ipc/repo";
import { describeCommand } from "../actions/commandText";
import { isExecuted, toastGitError, useGitAction } from "../actions/useGitAction";
import { useDiffView } from "../commit-detail/diffStore";
import { StatusIcon } from "../commit-detail/FileList";
import { WIP } from "../graph/selection";
import { invalidateRepo } from "../repo/invalidateRepo";
import { CommitComposer } from "./CommitComposer";
import { unstagePaths, useStatus } from "./useStatus";
import styles from "./ChangesPanel.module.css";

type SectionId = "unstaged" | "staged";

/** A row of the Changes panel: a status entry and the diff side it opens. */
interface ChangeItem {
  entry: StatusEntry;
  side: DiffSide;
}

interface Selection {
  section: SectionId;
  paths: ReadonlySet<string>;
  /** Where a Shift-click range starts. */
  anchor: string | null;
}

const NO_SELECTION: Selection = { section: "unstaged", paths: new Set(), anchor: null };

const itemKey = (item: ChangeItem) => item.entry.path;

function byPath(a: ChangeItem, b: ChangeItem): number {
  if (a.entry.path === b.entry.path) return 0;
  return a.entry.path < b.entry.path ? -1 : 1;
}

/** Unstaged (with untracked) and staged rows, each listed by path. */
function sectionsOf(status: WorkingStatus): Record<SectionId, ChangeItem[]> {
  return {
    unstaged: [
      ...status.unstaged.map((entry) => ({ entry, side: "unstaged" as const })),
      ...status.untracked.map((entry) => ({ entry, side: "untracked" as const })),
    ].sort(byPath),
    staged: status.staged.map((entry) => ({ entry, side: "staged" as const })).sort(byPath),
  };
}

interface SectionProps {
  title: string;
  count: number;
  action?: ReactNode;
  children: ReactNode;
  tone?: "warning";
}

function Section({ title, count, action, children, tone }: SectionProps) {
  const headingId = useId();
  return (
    <section className={styles.section} aria-labelledby={headingId} data-tone={tone}>
      <header className={styles.sectionHeader}>
        <h3 id={headingId} className={styles.sectionTitle}>
          {title}
          <span className={styles.count}>{count}</span>
        </h3>
        {action}
      </header>
      {children}
    </section>
  );
}

function PanelState({ children }: { children: ReactNode }) {
  return <div className={styles.state}>{children}</div>;
}

export interface ChangesPanelProps {
  tab: RepoTab;
}

/**
 * The working copy of a Repository Tab (the graph's WIP row): unstaged and staged files
 * with Stage / Unstage / Discard per file or per selection, Stage All / Unstage All,
 * Space to toggle the focused row, conflicted files listed read-only, and the commit
 * composer at the bottom. Every write goes through `useGitAction` (Command Preview,
 * Risky Action dialog for Discard). After a row's action, its dialog gives focus to the
 * row now in the acted row's place (see `returnFocusFor`).
 */
export function ChangesPanel({ tab }: ChangesPanelProps) {
  const { t } = useTranslation();
  const repoId = tab.repoId;
  const status = useStatus(repoId);
  const { run, disabled } = useGitAction(repoId);
  const open = useDiffView((s) => s.open);
  const openDiff = useDiffView((s) => s.openDiff);
  const [selection, setSelection] = useState<Selection>(NO_SELECTION);
  const [refreshing, setRefreshing] = useState(false);

  const sections = useMemo(
    () => (status.data ? sectionsOf(status.data) : { unstaged: [], staged: [] }),
    [status.data],
  );
  // Read by a dialog's focus resolver as it closes, after the refresh: the rows by then.
  const sectionsNow = useRef(sections);
  useLayoutEffect(() => {
    sectionsNow.current = sections;
  });
  const panelRef = useRef<HTMLDivElement>(null);
  const unstagedList = useRef<FileListHandle>(null);
  const stagedList = useRef<FileListHandle>(null);
  const lists: Record<SectionId, typeof unstagedList> = {
    unstaged: unstagedList,
    staged: stagedList,
  };

  /**
   * Where focus goes after an action on `item` in `section` (asked once its dialog closes,
   * the list refreshed): the row now at its index (clamped) in the same section; with that
   * section empty, the nearest row of the other one (Staged sits below Unstaged); with
   * both empty, the panel. Rows are found by their keys.
   */
  function returnFocusFor(section: SectionId, item: ChangeItem): ReturnFocus {
    const index = Math.max(
      0,
      sections[section].findIndex((i) => itemKey(i) === itemKey(item)),
    );
    const at = (s: SectionId, i: number): HTMLElement | null => {
      const items = sectionsNow.current[s];
      const target = items[Math.min(i, items.length - 1)];
      if (target === undefined) return null;
      const list = lists[s].current;
      // A virtualized row out of view: the list itself, rather than the other section.
      return list?.row(itemKey(target)) ?? list?.container() ?? null;
    };
    const other: SectionId = section === "unstaged" ? "staged" : "unstaged";
    return () =>
      at(section, index) ??
      at(other, section === "unstaged" ? 0 : Number.POSITIVE_INFINITY) ??
      panelRef.current;
  }

  /** Runs a write; a batch that ran clears the selection (its rows moved or went away). */
  const act = useCallback(
    async (makePlan: () => ReturnType<typeof planStage>, returnFocus?: ReturnFocus) => {
      if (isExecuted(await run(makePlan, { returnFocus }))) setSelection(NO_SELECTION);
    },
    [run],
  );
  const id = repoId ?? "";
  const stage = (items: readonly ChangeItem[], returnFocus?: ReturnFocus) =>
    act(
      () =>
        planStage(
          id,
          items.map((i) => i.entry.path),
        ),
      returnFocus,
    );
  const unstage = (items: readonly ChangeItem[], returnFocus?: ReturnFocus) =>
    act(() => planUnstage(id, unstagePaths(items.map((i) => i.entry))), returnFocus);
  const discard = (items: readonly ChangeItem[], returnFocus?: ReturnFocus) =>
    act(
      () =>
        planDiscard(
          id,
          items.map((i) => i.entry.path),
        ),
      returnFocus,
    );

  const isSelected = (section: SectionId, item: ChangeItem) =>
    selection.section === section && selection.paths.has(item.entry.path);

  /** What a row's action applies to: the selection when the row is part of it, else the row. */
  function targets(section: SectionId, item: ChangeItem): ChangeItem[] {
    if (!isSelected(section, item)) return [item];
    return sections[section].filter((i) => selection.paths.has(i.entry.path));
  }

  function onRowClick(section: SectionId, item: ChangeItem, e: MouseEvent<HTMLButtonElement>) {
    const path = item.entry.path;
    const items = sections[section];
    if (e.shiftKey && selection.section === section && selection.anchor !== null) {
      const from = items.findIndex((i) => i.entry.path === selection.anchor);
      const to = items.indexOf(item);
      if (from !== -1 && to !== -1) {
        const [lo, hi] = from < to ? [from, to] : [to, from];
        const paths = new Set(items.slice(lo, hi + 1).map((i) => i.entry.path));
        setSelection({ section, paths, anchor: selection.anchor });
        return;
      }
    }
    if (isMac() ? e.metaKey : e.ctrlKey) {
      const paths = new Set(selection.section === section ? selection.paths : []);
      if (paths.has(path)) paths.delete(path);
      else paths.add(path);
      setSelection({ section, paths, anchor: path });
      return;
    }
    setSelection({ section, paths: new Set([path]), anchor: path });
    openDiff({ tabId: tab.id, commitId: WIP, path, side: item.side });
  }

  function onRowKeyDown(section: SectionId, item: ChangeItem, e: KeyboardEvent) {
    // Shift+Space too: it would otherwise click the row (a plain click opens the diff).
    if (e.key !== " " || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    if (disabled || e.repeat) return;
    const items = targets(section, item);
    const back = returnFocusFor(section, item);
    void (section === "unstaged" ? stage(items, back) : unstage(items, back));
  }

  const isCurrent = (item: ChangeItem) =>
    open !== null &&
    open.tabId === tab.id &&
    open.commitId === WIP &&
    open.path === item.entry.path &&
    open.side === item.side;

  async function refresh() {
    if (repoId === null) return;
    setRefreshing(true);
    try {
      const changed = await refreshRepository(repoId);
      invalidateRepo(changed.repoId, changed);
    } catch (e) {
      toastGitError(e, t);
    } finally {
      setRefreshing(false);
    }
  }

  const renderRow = (item: ChangeItem) => (
    <>
      <StatusIcon status={item.entry.kind} />{" "}
      <FilePath
        path={item.entry.path}
        note={
          item.entry.oldPath ? t("detail.renamedFrom", { path: item.entry.oldPath }) : undefined
        }
      />
    </>
  );

  function list(section: SectionId) {
    const items = sections[section];
    if (items.length === 0) {
      return (
        <p className={styles.empty}>
          {t(section === "unstaged" ? "changes.noUnstaged" : "changes.noStaged")}
        </p>
      );
    }
    return (
      <FileList
        items={items}
        getKey={itemKey}
        label={t(section === "unstaged" ? "changes.unstaged" : "changes.staged")}
        handleRef={lists[section]}
        className={styles.list}
        renderRow={renderRow}
        isCurrent={isCurrent}
        isSelected={(item) => isSelected(section, item)}
        onRowClick={(item, e) => onRowClick(section, item, e)}
        onRowKeyDown={(item, e) => onRowKeyDown(section, item, e)}
        renderActions={(item, { tabIndex }) =>
          section === "unstaged" ? (
            <>
              <IconButton
                icon={Undo2}
                size="sm"
                label={t("changes.discard")}
                description={t("changes.discardHint")}
                command={describeCommand("discard")}
                tabIndex={tabIndex}
                disabled={disabled}
                onClick={() => void discard(targets(section, item), returnFocusFor(section, item))}
              />
              <IconButton
                icon={Plus}
                size="sm"
                label={t("changes.stage")}
                description={t("changes.stageHint")}
                command={describeCommand("stage")}
                tabIndex={tabIndex}
                disabled={disabled}
                onClick={() => void stage(targets(section, item), returnFocusFor(section, item))}
              />
            </>
          ) : (
            <IconButton
              icon={Minus}
              size="sm"
              label={t("changes.unstage")}
              description={t("changes.unstageHint")}
              command={describeCommand("unstage")}
              tabIndex={tabIndex}
              disabled={disabled}
              onClick={() => void unstage(targets(section, item), returnFocusFor(section, item))}
            />
          )
        }
      />
    );
  }

  let body: ReactNode;
  if (status.error) {
    body = (
      <PanelState>
        <div role="alert" className={styles.stateText}>
          <p>{t("changes.loadFailed", { message: toIpcError(status.error).message })}</p>
          <Button size="sm" onClick={() => void status.refetch()}>
            {t("common.retry")}
          </Button>
        </div>
      </PanelState>
    );
  } else if (!status.data) {
    body = (
      <PanelState>
        <span role="status" className={styles.hint}>
          {t("changes.loading")}
        </span>
      </PanelState>
    );
  } else if (status.data.isClean) {
    body = (
      <PanelState>
        <CircleCheck className={styles.stateIcon} aria-hidden="true" strokeWidth={1.5} />
        <p className={styles.stateTitle}>{t("changes.clean")}</p>
        <p className={styles.hint}>{t("changes.cleanHint")}</p>
      </PanelState>
    );
  } else {
    const conflicted = status.data.conflicted.map((entry) => ({
      entry,
      side: "unstaged" as const,
    }));
    body = (
      <div className={styles.sections}>
        {conflicted.length > 0 && (
          <Section title={t("changes.conflicts")} count={conflicted.length} tone="warning">
            <p className={styles.note}>{t("changes.conflictsNote")}</p>
            <FileList
              items={conflicted}
              getKey={itemKey}
              label={t("changes.conflicts")}
              className={styles.list}
              renderRow={renderRow}
            />
          </Section>
        )}
        <Section
          title={t("changes.unstaged")}
          count={sections.unstaged.length}
          action={
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled || sections.unstaged.length === 0}
              onClick={() => void stage(sections.unstaged)}
            >
              {t("changes.stageAll")}
            </Button>
          }
        >
          {list("unstaged")}
        </Section>
        <Section
          title={t("changes.staged")}
          count={sections.staged.length}
          action={
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled || sections.staged.length === 0}
              onClick={() => void unstage(sections.staged)}
            >
              {t("changes.unstageAll")}
            </Button>
          }
        >
          {list("staged")}
        </Section>
      </div>
    );
  }

  return (
    <div ref={panelRef} className={styles.panel}>
      <header className={styles.header}>
        <h2 className={styles.title}>{t("changes.title")}</h2>
        <IconButton
          icon={RotateCw}
          label={t("changes.refresh")}
          disabled={repoId === null || refreshing}
          onClick={() => void refresh()}
        />
      </header>
      {body}
      {repoId !== null && status.data && (
        <CommitComposer repoId={repoId} tabId={tab.id} stagedCount={status.data.staged.length} />
      )}
    </div>
  );
}
