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
import { ActionMenuItems } from "../actions/ActionMenu";
import { FileMenuItems } from "./FileMenuItems";
import { describeCommand } from "../actions/commandText";
import type { RepoAction } from "../actions/registry";
import { useConflictActions } from "../actions/useRepoActions";
import { isExecuted, toastGitError, useGitAction } from "../actions/useGitAction";
import { useDiffView } from "../commit-detail/diffStore";
import { StatusIcon } from "../commit-detail/FileList";
import { canOpenInMergetool, worktreeFileMayBeMissing } from "../conflicts/mergetool";
import { useConflict } from "../conflicts/useConflict";
import { WIP } from "../graph/selection";
import { invalidateRepo } from "../repo/invalidateRepo";
import { CommitComposer } from "./CommitComposer";
import { unstagePaths, useStatus } from "./useStatus";
import { tutorialTarget, TUTORIAL_TARGETS } from "../tutorial/targets";
import styles from "./ChangesPanel.module.css";

type SectionId = "conflicted" | "unstaged" | "staged";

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

/** Conflicted, unstaged (with untracked) and staged rows, each listed by path. */
function sectionsOf(status: WorkingStatus): Record<SectionId, ChangeItem[]> {
  return {
    conflicted: status.conflicted
      .map((entry) => ({ entry, side: "unstaged" as const }))
      .sort(byPath),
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

/**
 * A conflicted row's menu: Take Ours, Take Theirs and Mark Resolved for `paths` (the
 * selection, or the row), and Open in Mergetool for the row itself when git's mergetool
 * can open it (known once its conflict is read; offered while that loads). Rendered only
 * while the menu is open.
 */
function ConflictMenuItems({
  tab,
  paths,
  path,
  returnFocus,
}: {
  tab: RepoTab;
  paths: readonly string[];
  path: string;
  returnFocus: ReturnFocus;
}) {
  const { sides, mergetool } = useConflictActions(tab);
  const file = useConflict(tab.repoId, path).data;
  const mergeable = file === undefined || canOpenInMergetool(file);
  const withFocus = (action: RepoAction): RepoAction => ({
    ...action,
    perform: () => action.perform({ returnFocus }),
  });
  const actions = [...sides(paths), ...(mergeable ? [mergetool(path)] : [])].map(withFocus);
  return (
    <>
      <ActionMenuItems actions={actions} />
      <FileMenuItems
        repoId={tab.repoId}
        path={path}
        separated
        canOpen={file === undefined || !worktreeFileMayBeMissing(file)}
      />
    </>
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
 * Space to toggle the focused row, conflicted files (a click or Enter opens the Conflict
 * View; their menu takes a side, marks resolved, or opens the mergetool, for the whole
 * selection), and the commit composer at the bottom. Every write goes through `useGitAction` (Command Preview,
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
    () => (status.data ? sectionsOf(status.data) : { conflicted: [], unstaged: [], staged: [] }),
    [status.data],
  );
  // Read by a dialog's focus resolver as it closes, after the refresh: the rows by then.
  const sectionsNow = useRef(sections);
  useLayoutEffect(() => {
    sectionsNow.current = sections;
  });
  const panelRef = useRef<HTMLDivElement>(null);
  const conflictedList = useRef<FileListHandle>(null);
  const unstagedList = useRef<FileListHandle>(null);
  const stagedList = useRef<FileListHandle>(null);
  const lists: Record<SectionId, typeof unstagedList> = {
    conflicted: conflictedList,
    unstaged: unstagedList,
    staged: stagedList,
  };

  /**
   * Where focus goes after an action on `item` in `section` (asked once its dialog closes,
   * the list refreshed): the row now at its index (clamped) in the same section; with that
   * section empty, the nearest row of the next one (Conflicts, then Unstaged, then
   * Staged, top to bottom); with all empty, the panel. Rows are found by their keys.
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
    const last = Number.POSITIVE_INFINITY;
    const nearest: [SectionId, number][] =
      section === "staged"
        ? [
            ["unstaged", last],
            ["conflicted", last],
          ]
        : section === "unstaged"
          ? [
              ["staged", 0],
              ["conflicted", last],
            ]
          : [
              ["unstaged", 0],
              ["staged", 0],
            ];
    return () =>
      at(section, index) ??
      nearest.reduce<HTMLElement | null>((found, [s, i]) => found ?? at(s, i), null) ??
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
    if (section === "conflicted") openDiff({ tabId: tab.id, commitId: WIP, path, conflict: true });
    else openDiff({ tabId: tab.id, commitId: WIP, path, side: item.side });
  }

  function onRowKeyDown(section: SectionId, item: ChangeItem, e: KeyboardEvent) {
    // A conflicted row has no stage toggle: Space opens it, like Enter.
    if (section === "conflicted") return;
    // Shift+Space too: it would otherwise click the row (a plain click opens the diff).
    if (e.key !== " " || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    if (disabled || e.repeat) return;
    const items = targets(section, item);
    const back = returnFocusFor(section, item);
    void (section === "unstaged" ? stage(items, back) : unstage(items, back));
  }

  const isCurrent = (section: SectionId, item: ChangeItem) =>
    open !== null &&
    open.tabId === tab.id &&
    open.commitId === WIP &&
    open.path === item.entry.path &&
    (section === "conflicted" ? open.conflict === true : !open.conflict && open.side === item.side);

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
        isCurrent={(item) => isCurrent(section, item)}
        isSelected={(item) => isSelected(section, item)}
        onRowClick={(item, e) => onRowClick(section, item, e)}
        onRowKeyDown={(item, e) => onRowKeyDown(section, item, e)}
        // A deleted file has nothing to open or show.
        rowMenu={(item) =>
          item.entry.kind === "deleted" ? undefined : (
            <FileMenuItems repoId={repoId} path={item.entry.path} />
          )
        }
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
    const conflicted = sections.conflicted;
    body = (
      <div className={styles.sections}>
        {conflicted.length > 0 && (
          <Section title={t("changes.conflicts")} count={conflicted.length} tone="warning">
            <p className={styles.note}>{t("changes.conflictsHint")}</p>
            <FileList
              items={conflicted}
              getKey={itemKey}
              label={t("changes.conflicts")}
              handleRef={conflictedList}
              className={styles.list}
              renderRow={renderRow}
              isCurrent={(item) => isCurrent("conflicted", item)}
              isSelected={(item) => isSelected("conflicted", item)}
              onRowClick={(item, e) => onRowClick("conflicted", item, e)}
              onRowKeyDown={(item, e) => onRowKeyDown("conflicted", item, e)}
              rowMenu={(item) => (
                <ConflictMenuItems
                  tab={tab}
                  paths={targets("conflicted", item).map((i) => i.entry.path)}
                  path={item.entry.path}
                  returnFocus={returnFocusFor("conflicted", item)}
                />
              )}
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
              {...tutorialTarget(TUTORIAL_TARGETS.stage)}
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
        <CommitComposer
          repoId={repoId}
          tabId={tab.id}
          stagedCount={status.data.staged.length}
          conflictedCount={status.data.conflicted.length}
        />
      )}
    </div>
  );
}
