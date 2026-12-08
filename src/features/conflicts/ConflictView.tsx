import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronsUpDown, FileWarning, RotateCw } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { DETAIL_REGION_ID } from "../../app/regions";
import type { RepoTab } from "../../app/store/tabs";
import { spring } from "../../design/motion";
import { Button, Dialog, IconButton, Tooltip } from "../../design/primitives";
import type { ReturnFocus } from "../../design/primitives";
import type { ConflictFile } from "../../ipc/bindings/ConflictFile";
import type { HunkChoice } from "../../ipc/bindings/HunkChoice";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { Region } from "../../ipc/bindings/Region";
import type { SideLabel } from "../../ipc/bindings/SideLabel";
import { toIpcError } from "../../ipc/errors";
import type { IpcError } from "../../ipc/errors";
import {
  planMarkResolved,
  openInEditor,
  planMergetool,
  planResolveHunks,
  planResolveText,
  planTakeSide,
} from "../../ipc/repo";
import type { ExecResult } from "../../ipc/bindings/ExecResult";
import { ActionButton } from "../actions/ActionButton";
import { describeCommand, escapeHidden } from "../actions/commandText";
import { isExecuted, toastGitError, useGitAction } from "../actions/useGitAction";
import type { GitActionOutcome } from "../actions/useGitAction";
import { useConflictActions } from "../actions/useRepoActions";
import { useStatus } from "../changes/useStatus";
import { splitPath } from "../commit-detail/format";
import { useDiffView } from "../commit-detail/diffStore";
import type { LeaveGuard } from "../commit-detail/diffStore";
import { useDiffFocus } from "../commit-detail/useDiffFocus";
import { useNetworkAction } from "../remotes/useNetworkAction";
import { cancelRunningOp, useRunningMergetool } from "../remotes/useNetworkOps";
import { whenRepoRefreshed } from "../repo/generation";
import { useSettings } from "../settings/store";
import { composeResult, countMarkers } from "./compose";
import { ConflictRegionCard, linesOf } from "./ConflictRegionCard";
import type { ConflictRegion } from "./ConflictRegionCard";
import { canOpenInMergetool, useMergetoolRequest, worktreeFileMayBeMissing } from "./mergetool";
import { conflictKey, useConflict } from "./useConflict";
import { useEffectiveMergetool } from "./useMergetoolConfig";
import { useOperationState } from "./useOperationState";
import styles from "./ConflictView.module.css";

/** Unchanged lines kept in view next to each conflict; the rest fold behind an expander. */
const CONTEXT_LINES = 3;

const isConflict = (region: Region): region is ConflictRegion => region.kind === "conflict";

/**
 * Where focus goes once `path` was resolved: the row of the next conflicted file in the
 * Changes panel (`before`, in its order, nearest after `path` first), else the panel's
 * first row, else the panel itself.
 */
function rowAfterResolve(path: string, before: readonly string[], listLabel: string) {
  const detail = document.getElementById(DETAIL_REGION_ID);
  if (detail === null) return null;
  const list = Array.from(detail.querySelectorAll<HTMLElement>("ul[aria-label]")).find(
    (ul) => ul.getAttribute("aria-label") === listLabel,
  );
  const rowOf = (key: string): HTMLElement | null => {
    for (const item of list?.querySelectorAll<HTMLElement>("li[data-key]") ?? []) {
      if (item.dataset.key === key) return item.querySelector<HTMLElement>("button");
    }
    return null;
  };
  const at = before.indexOf(path);
  const order = at < 0 ? before : [...before.slice(at + 1), ...before.slice(0, at).reverse()];
  for (const candidate of order) {
    const row = candidate === path ? null : rowOf(candidate);
    if (row !== null) return row;
  }
  return detail.querySelector<HTMLElement>("li[data-key] button") ?? detail;
}

/** Common text folded to the lines next to its conflicts, with an expander for the rest. */
function CommonRun({
  text,
  head,
  tail,
  expanded,
  onExpand,
}: {
  text: string;
  /** Lines kept at the start (after a conflict) and at the end (before one). */
  head: number;
  tail: number;
  expanded: boolean;
  onExpand(): void;
}) {
  const { t } = useTranslation();
  const lines = linesOf(text);
  const hidden = lines.length - head - tail;
  const fold = !expanded && hidden > 0;
  const shown = (from: number, to: number) =>
    lines.slice(from, to).map((line, i) => (
      <span key={from + i} className={styles.codeLine}>
        {line === "" ? " " : line}
      </span>
    ));
  if (lines.length === 0) return null;
  return (
    <div className={styles.common}>
      {fold ? (
        <>
          {head > 0 && <pre className={styles.commonCode}>{shown(0, head)}</pre>}
          <button type="button" className={styles.expander} onClick={onExpand}>
            <ChevronsUpDown aria-hidden="true" size={14} strokeWidth={1.75} />
            {t("conflicts.unchangedLines", { count: hidden })}
          </button>
          {tail > 0 && (
            <pre className={styles.commonCode}>{shown(lines.length - tail, lines.length)}</pre>
          )}
        </>
      ) : (
        <pre className={styles.commonCode}>{shown(0, lines.length)}</pre>
      )}
    </div>
  );
}

function Notice({ children, icon = true }: { children: ReactNode; icon?: boolean }) {
  return (
    <div className={styles.notice}>
      {icon && (
        <FileWarning
          aria-hidden="true"
          size={16}
          strokeWidth={1.75}
          className={styles.noticeIcon}
        />
      )}
      <p>{children}</p>
    </div>
  );
}

function Skeleton() {
  const { t } = useTranslation();
  return (
    <div className={styles.skeletons}>
      <span role="status" className={styles.srOnly}>
        {t("conflicts.loading")}
      </span>
      {[46, 70, 58, 82, 38].map((w, i) => (
        <span key={i} className={styles.skeleton} style={{ width: `${w}%` }} aria-hidden="true" />
      ))}
    </div>
  );
}

/** A side as labelled on screen: the operation's name for it, else the marker label. */
function sideLabel(label: SideLabel | null | undefined, marker: string | undefined) {
  if (label) return { name: escapeHidden(label.name), summary: label.summary };
  return { name: marker === undefined ? "" : escapeHidden(marker), summary: null };
}

/** The one-line reason a file has no text view. */
function reasonKey(file: ConflictFile, reason: string): string {
  const deletedOnOneSide = file.kind === "deletedByUs" || file.kind === "deletedByThem";
  if (reason === "noMarkers" && deletedOnOneSide) return "conflicts.reasons.deletedOnOneSide";
  return `conflicts.reasons.${reason}`;
}

/** What the confirmation dialog asks. */
type Confirm =
  /** Conflict markers would be staged (Mark Resolved, or Save of an edited result). */
  | { kind: "markers"; count: number; action: "markResolved" | "save"; proceed(): void }
  /** Back to Choices from an edited result. */
  | { kind: "leaveEditor" }
  /** The edited result would be lost (the view closes or is left, or a whole-file action runs). */
  | { kind: "discard"; proceed(): void };

interface Editor {
  text: string;
  /** What it was prefilled with: anything else is unsaved. */
  prefill: string;
}

export interface ConflictViewProps {
  tab: RepoTab;
  path: string;
  /** Back to the graph (back button or Esc). */
  onClose(): void;
}

/**
 * One conflicted file, shown over the graph like a diff. Whole-file Take Ours / Take
 * Theirs / Mark Resolved; for a text file, a card per conflict with Use Ours / Use Theirs /
 * Use Both and Save and Mark Resolved, or the result edited by hand. Every write goes
 * through `useGitAction` (Command Preview, errors, busy state) and sends the
 * `worktreeOid` it was shown: a file that changed since is reloaded, the choices reset.
 * A both-modified or both-added file can open in the external mergetool (Open in
 * Mergetool here, or in its Changes panel row's menu, which opens this view): while the
 * tool runs the view says it is waiting for it, with Cancel, and other writes wait.
 * Once the file is resolved the view closes and focus moves to the next conflicted file
 * in the Changes panel. Render with a per-file `key`.
 */
export function ConflictView({ tab, path, onClose }: ConflictViewProps) {
  const { t } = useTranslation();
  const repoId = tab.repoId;
  const id = repoId ?? "";
  const query = useConflict(repoId, path);
  const operation = useOperationState(repoId).data;
  const status = useStatus(repoId);
  const { run, disabled } = useGitAction(repoId);
  const { run: runStreamed } = useNetworkAction(repoId);
  const mergetoolAction = useConflictActions(tab).mergetool(path);
  const effective = useEffectiveMergetool(repoId);
  const tool = effective.data?.tool ?? null;
  const editorCommand = useSettings((s) => s.editorCommand);
  const runningTool = useRunningMergetool(repoId);
  const waiting = runningTool?.path === path ? runningTool : undefined;
  const requested = useMergetoolRequest(
    (s) => s.request?.tabId === tab.id && s.request.path === path,
  );
  const mergetoolSlot = useRef<HTMLSpanElement>(null);
  const waitCancelRef = useRef<HTMLButtonElement>(null);
  const client = useQueryClient();
  const reduced = useReducedMotion() ?? false;

  const [choices, setChoices] = useState<readonly (HunkChoice | null)[]>([]);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const [editor, setEditor] = useState<Editor | null>(null);
  const [reloaded, setReloaded] = useState(false);
  /** Bumped whenever the file was reloaded under the view (see the focus effect below). */
  const [reloads, setReloads] = useState(0);
  /** A resolving write (or the mergetool) is under way: it closes the view itself. */
  const [resolving, setResolving] = useState(false);
  // Kept while the dialog fades out, so its copy doesn't change as it leaves.
  const [confirm, setConfirmState] = useState<{ value: Confirm; open: boolean }>({
    value: { kind: "leaveEditor" },
    open: false,
  });
  const setConfirm = (value: Confirm | null) =>
    setConfirmState((current) =>
      value === null ? { ...current, open: false } : { value, open: true },
    );
  /** Set just before the view closes on its own terms: its leave guard then lets it go. */
  const leaving = useRef(false);
  /** The `worktreeOid` the choices and the editor belong to (`undefined`: nothing shown yet). */
  const [shownOid, setShownOid] = useState<string | null | undefined>(undefined);
  const returnTo = useRef<ReturnFocus | null>(null);
  const mounted = useRef(true);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function reset() {
    setChoices([]);
    setExpanded(new Set());
    setEditor(null);
    setReloaded(true);
    setReloads((n) => n + 1);
  }

  const file = query.data;
  // The file on disk changed (a refetch brought another blob): what was chosen or typed
  // was for the old text.
  if (file !== undefined && file.worktreeOid !== shownOid) {
    if (shownOid !== undefined) reset();
    setShownOid(file.worktreeOid);
  }

  const dirty = editor !== null && editor.text !== editor.prefill;
  /** Closes the view without asking (what it held is saved, or the user let it go). */
  const closeNow = () => {
    leaving.current = true;
    onClose();
  };
  /** Asks before `proceed` throws the edited result away. */
  const askDiscard = (proceed: () => void) => setConfirm({ kind: "discard", proceed });
  const requestClose = () => (dirty ? askDiscard(closeNow) : onClose());
  const viewRef = useDiffFocus(requestClose, returnTo);

  // Edit Result moves focus into the textarea, Back to Choices back to Edit Result; only
  // when the toggle itself asked for it, never on first render or a refetch.
  const editing = editor !== null;
  const focusAfterToggle = useRef<"editor" | "toggle" | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const editToggleRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const target = focusAfterToggle.current;
    focusAfterToggle.current = null;
    if (target === "editor") {
      const area = textareaRef.current;
      area?.focus({ preventScroll: true });
      area?.setSelectionRange(0, 0);
    } else if (target === "toggle") {
      editToggleRef.current?.focus({ preventScroll: true });
    }
  }, [editing]);

  // While the result holds unsaved text, opening another file, closing the view, or
  // leaving its tab or commit asks first.
  useEffect(() => {
    if (!dirty) return;
    const guard: LeaveGuard = (proceed) => {
      if (leaving.current) return true;
      askDiscard(() => {
        leaving.current = true;
        proceed();
      });
      return false;
    };
    useDiffView.getState().setGuard(guard);
    return () => {
      if (useDiffView.getState().guard === guard) useDiffView.getState().setGuard(null);
    };
    // `askDiscard` only sets state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty]);

  const regions = file?.text.kind === "regions" ? file.text.regions : null;
  const conflicts = regions?.filter(isConflict) ?? [];
  const firstConflict = conflicts[0];
  const ours = sideLabel(operation?.ours, firstConflict?.oursLabel);
  const theirs = sideLabel(operation?.theirs, firstConflict?.theirsLabel);
  const chosen = conflicts.filter((_, i) => (choices[i] ?? null) !== null).length;
  const allChosen = conflicts.length > 0 && chosen === conflicts.length;
  // A textarea only gives back LF; the backend restores CRLF only for an all-CRLF file, so
  // editing a file that mixes endings would rewrite lines nobody touched. Choices only.
  const mixedEol = file?.text.kind === "regions" && file.text.eol === "mixed";
  const mixedHintId = useId();
  const markerSize = file?.text.kind === "regions" ? file.text.markerSize : 7;

  /** Where focus goes once `path` is resolved: the next conflicted file's row. */
  function nextRowFocus(): ReturnFocus {
    const before = (status.data?.conflicted ?? []).map((entry) => entry.path);
    const listLabel = t("changes.conflicts");
    return () => rowAfterResolve(path, before, listLabel);
  }

  // Resolved elsewhere (a terminal, another view): the file is no longer conflicted, and
  // what is shown is stale. The view closes rather than write against it. A write of this
  // view's own closes the view itself, once the lists refreshed.
  const gone = query.error !== null && toIpcError(query.error).kind === "notConflicted";
  useEffect(() => {
    if (!gone || resolving) return;
    returnTo.current = nextRowFocus();
    closeNow();
    // Closes once per disappearance; the rest is read as it happens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone, resolving]);

  // The file reloaded under the view: what had focus (the result editor, a card's button)
  // may be gone. Focus stays in the view: the first conflict's first choice, else the view.
  useEffect(() => {
    if (reloads === 0) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const view = viewRef.current;
    const first = view?.querySelector<HTMLElement>('[role="group"] button');
    (first ?? view)?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloads]);

  function onError(error: IpcError): boolean {
    if (error.kind !== "conflictChanged") return false;
    reset();
    void client.invalidateQueries({ queryKey: conflictKey(repoId, path) });
    return true;
  }

  /**
   * Runs a resolving write with `start` (given where focus goes once it ran); once it ran
   * and the lists refreshed, the view closes.
   */
  async function resolveWith(start: (back: ReturnFocus) => Promise<GitActionOutcome>) {
    if (repoId === null) return;
    const back = nextRowFocus();
    setResolving(true);
    try {
      const outcome = await start(back);
      if (!isExecuted(outcome)) return;
      await closeAfter(outcome, back);
    } finally {
      if (mounted.current) setResolving(false);
    }
  }

  async function closeAfter(outcome: ExecResult, back: ReturnFocus) {
    if (repoId === null) return;
    await whenRepoRefreshed(repoId, outcome.generation);
    if (!mounted.current) return;
    returnTo.current = back;
    closeNow();
  }

  /** Runs a resolving write; once it ran and the lists refreshed, the view closes. */
  function write(makePlan: () => Promise<OpPlanView>) {
    return resolveWith((back) => run(makePlan, { onError, returnFocus: back }));
  }

  /**
   * The external mergetool, run like a network operation (streamed, cancellable). A tool
   * that resolved the file closes the view; a cancelled wait or a failed run leaves it.
   * The preview dialog, if any, gives focus to Cancel as the wait starts.
   */
  function launchMergetool() {
    void resolveWith(() =>
      runStreamed("mergetool", () => planMergetool(id, path, effective.picked), {
        path,
        returnFocus: () => waitCancelRef.current,
      }),
    );
  }

  // Open in Mergetool (here or in the row menu) asks this file's view to start the tool.
  useEffect(() => {
    if (!requested) return;
    useMergetoolRequest.getState().consume(tab.id, path);
    launchMergetool();
    // Started once per request; `launchMergetool` reads the latest state when it runs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requested]);

  // Focus follows the wait: to Cancel as it starts, back to Open in Mergetool as it ends,
  // unless the user has moved it somewhere else meanwhile.
  const waitingId = waiting?.planId;
  useEffect(() => {
    const active = document.activeElement;
    const lost = active === null || active === document.body;
    if (waitingId !== undefined) {
      if (lost || mergetoolSlot.current?.contains(active)) waitCancelRef.current?.focus();
    } else if (lost) {
      mergetoolSlot.current?.querySelector<HTMLElement>("button")?.focus();
    }
  }, [waitingId]);

  function choose(index: number, choice: HunkChoice) {
    setChoices((current) => {
      const next = conflicts.map((_, i) => current[i] ?? null);
      next[index] = choice;
      return next;
    });
    setReloaded(false);
  }

  function save() {
    if (file === undefined || regions === null || gone) return;
    const expected = file.worktreeOid;
    if (editor !== null) {
      const text = editor.text;
      const proceed = () => void write(() => planResolveText(id, path, text, expected));
      // Markers left in the typed result would be staged as they are: ask first.
      const count = countMarkers(text, markerSize);
      if (count > 0) setConfirm({ kind: "markers", count, action: "save", proceed });
      else proceed();
      return;
    }
    if (!allChosen) return;
    const picked = conflicts
      .map((_, i) => choices[i] ?? null)
      .filter((choice): choice is HunkChoice => choice !== null);
    void write(() => planResolveHunks(id, path, picked, expected));
  }

  function openEditor() {
    if (file?.text.kind !== "regions" || mixedEol) return;
    // A textarea's value has LF line breaks; a CRLF file gets them back from the backend.
    const prefill = composeResult(file.text, choices).replace(/\r\n/g, "\n");
    focusAfterToggle.current = "editor";
    setEditor({ text: prefill, prefill });
  }

  function leaveEditor() {
    focusAfterToggle.current = "toggle";
    setEditor(null);
  }

  function onConfirmed() {
    if (!confirm.open) return;
    const what = confirm.value;
    setConfirm(null);
    if (what.kind === "leaveEditor") leaveEditor();
    else what.proceed();
  }

  /** Runs a whole-file action, after asking when it would throw an edited result away. */
  function wholeFile(action: () => void) {
    if (!dirty) return action();
    askDiscard(() => {
      setEditor(null);
      action();
    });
  }

  function markResolved() {
    wholeFile(() => {
      const proceed = () => void write(() => planMarkResolved(id, [path]));
      // The file is staged as it is on disk: markers in it (in a block, malformed or
      // stray) would be staged too.
      const count = file?.markerCount ?? 0;
      if (count > 0) setConfirm({ kind: "markers", count, action: "markResolved", proceed });
      else proceed();
    });
  }

  const { dir, name } = splitPath(path);
  const shownPath = escapeHidden(path);
  const submodule = file?.text.kind === "unavailable" && file.text.reason === "submodule";

  const takeSide = (side: "ours" | "theirs", label: ReturnType<typeof sideLabel>) => (
    <Tooltip
      content={
        <>
          {label.summary !== null && (
            <span className={styles.tooltipSummary}>{escapeHidden(label.summary)}</span>
          )}
          <span className={styles.tooltipHint}>
            {t(side === "ours" ? "conflicts.takeOursHint" : "conflicts.takeTheirsHint")}
          </span>
        </>
      }
      command={describeCommand(side === "ours" ? "takeOurs" : "takeTheirs")}
    >
      <Button
        size="sm"
        disabled={disabled}
        onClick={() => wholeFile(() => void write(() => planTakeSide(id, [path], side)))}
      >
        {t(side === "ours" ? "conflicts.takeOurs" : "conflicts.takeTheirs")}
        {label.name !== "" && <span className={styles.takeLabel}> {label.name}</span>}
      </Button>
    </Tooltip>
  );

  let body: ReactNode;
  if (file === undefined) {
    body = query.error ? (
      <div className={styles.error} role="alert">
        <p>{t("conflicts.loadFailed", { message: toIpcError(query.error).message })}</p>
        <Button size="sm" onClick={() => void query.refetch()}>
          {t("common.retry")}
        </Button>
      </div>
    ) : (
      <Skeleton />
    );
  } else if (file.text.kind === "unavailable") {
    body = submodule ? (
      <Notice>{t("conflicts.submodule")}</Notice>
    ) : (
      <Notice>{t(reasonKey(file, file.text.reason))}</Notice>
    );
  } else if (editor !== null) {
    body = (
      <div className={styles.editor}>
        <textarea
          className={styles.textarea}
          aria-label={t("conflicts.result", { path: shownPath })}
          ref={textareaRef}
          value={editor.text}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => setEditor({ ...editor, text: e.target.value })}
        />
      </div>
    );
  } else {
    const all = file.text.regions;
    let conflictIndex = 0;
    body = (
      <div className={styles.scroller} data-testid="conflict-scroller" tabIndex={-1}>
        {all.map((region, i) => {
          let content: ReactNode;
          if (region.kind === "common") {
            content = (
              <CommonRun
                text={region.text}
                head={i === 0 ? 0 : CONTEXT_LINES}
                tail={i === all.length - 1 ? 0 : CONTEXT_LINES}
                expanded={expanded.has(i)}
                onExpand={() => setExpanded((open) => new Set(open).add(i))}
              />
            );
          } else {
            const index = conflictIndex++;
            content = (
              <ConflictRegionCard
                index={index}
                count={conflicts.length}
                region={region}
                choice={choices[index] ?? null}
                onChoose={(choice) => choose(index, choice)}
                oursLabel={operation?.ours ? ours.name : escapeHidden(region.oursLabel)}
                theirsLabel={operation?.theirs ? theirs.name : escapeHidden(region.theirsLabel)}
              />
            );
          }
          // What follows a card that grew or shrank glides to its new place.
          return (
            <motion.div
              key={i}
              layout={reduced ? false : "position"}
              transition={spring.default}
              className={styles.segment}
            >
              {content}
            </motion.div>
          );
        })}
      </div>
    );
  }

  const textView = file?.text.kind === "regions";

  return (
    <section
      ref={viewRef}
      data-testid="conflict-view"
      className={styles.view}
      aria-label={t("conflicts.label", { path: shownPath })}
      tabIndex={-1}
    >
      <header className={styles.bar}>
        <IconButton
          icon={ArrowLeft}
          label={t("diff.back")}
          shortcut="Escape"
          onClick={requestClose}
        />
        <h2 className={styles.title}>
          <span className={styles.name}>{escapeHidden(name)}</span>
          {dir && <span className={styles.dir}>{escapeHidden(dir.replace(/\/$/, ""))}</span>}
        </h2>
        {file && <span className={styles.kind}>{t(`conflicts.kind.${file.kind}`)}</span>}
      </header>
      {file && !submodule && (
        <div className={styles.wholeFile}>
          {takeSide("ours", ours)}
          {takeSide("theirs", theirs)}
          <div className={styles.trailing}>
            {canOpenInMergetool(file) && (
              <span ref={mergetoolSlot} className={styles.mergetoolSlot}>
                <ActionButton action={mergetoolAction} />
              </span>
            )}
            {!worktreeFileMayBeMissing(file) && (
              <Button
                size="sm"
                onClick={() =>
                  void openInEditor(id, path, editorCommand).catch((e) => toastGitError(e, t))
                }
              >
                {t("files.openInEditor")}
              </Button>
            )}
            <Tooltip
              content={t("conflicts.markResolvedHint")}
              command={describeCommand("markResolved")}
            >
              <Button size="sm" disabled={disabled} onClick={markResolved}>
                {t("conflicts.markResolved")}
              </Button>
            </Tooltip>
          </div>
        </div>
      )}
      {/* The wait for the mergetool; its status line is a live region that stays mounted */}
      <div className={styles.waiting} data-active={waiting ? "" : undefined}>
        <div role="status" className={styles.waitingStatus}>
          {waiting && (
            <>
              <span className={styles.waitingDot} aria-hidden="true" />
              <p className={styles.waitingText}>
                {waiting.cancelling
                  ? t("remotes.progress.cancelling")
                  : t("conflicts.mergetool.waiting", {
                      tool: escapeHidden(tool ?? "mergetool"),
                    })}
              </p>
            </>
          )}
        </div>
        {waiting && (
          <Button
            ref={waitCancelRef}
            size="sm"
            variant="ghost"
            disabled={waiting.cancelling}
            onClick={() => cancelRunningOp(waiting)}
          >
            {t("common.cancel")}
          </Button>
        )}
      </div>
      {/* A live region that stays mounted, so the note is announced when it appears */}
      <div role="status" className={styles.noteRegion}>
        {reloaded && (
          <p className={styles.note}>
            <RotateCw aria-hidden="true" size={14} strokeWidth={1.75} />
            {t("conflicts.reloaded")}
          </p>
        )}
      </div>
      {body}
      {textView && mixedEol && (
        <p id={mixedHintId} className={styles.mixedHint}>
          {t("conflicts.mixedEolHint")}
        </p>
      )}
      {textView && (
        <footer className={styles.footer}>
          {editor === null ? (
            <p role="status" className={styles.counter}>
              {t("conflicts.chosen", { chosen, count: conflicts.length })}
            </p>
          ) : null}
          <div className={styles.footerActions}>
            <Button
              ref={editToggleRef}
              size="sm"
              variant="ghost"
              disabled={editor === null && mixedEol}
              aria-describedby={mixedEol ? mixedHintId : undefined}
              onClick={() => {
                if (editor === null) openEditor();
                else if (dirty) setConfirm({ kind: "leaveEditor" });
                else leaveEditor();
              }}
            >
              {t(editor === null ? "conflicts.editResult" : "conflicts.backToChoices")}
            </Button>
            <Tooltip content={t("conflicts.saveHint")} command={describeCommand("resolveConflict")}>
              <Button
                size="sm"
                variant="primary"
                disabled={disabled || gone || (editor === null && !allChosen)}
                onClick={save}
              >
                {t("conflicts.save")}
              </Button>
            </Tooltip>
          </div>
        </footer>
      )}
      <Dialog
        open={confirm.open}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        role="alertdialog"
        initialFocusRef={cancelRef}
        title={
          confirm.value.kind === "markers"
            ? t("conflicts.markersLeft", { file: shownPath, count: confirm.value.count })
            : t("conflicts.discardEdits.title")
        }
        description={
          confirm.value.kind === "markers"
            ? undefined
            : t(
                confirm.value.kind === "leaveEditor"
                  ? "conflicts.discardEdits.description"
                  : "conflicts.discardEdits.lost",
              )
        }
        actions={
          <>
            <Button ref={cancelRef} variant="secondary" onClick={() => setConfirm(null)}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" onClick={onConfirmed}>
              {t(
                confirm.value.kind === "markers"
                  ? confirm.value.action === "save"
                    ? "conflicts.save"
                    : "conflicts.markResolved"
                  : "conflicts.discardEdits.confirm",
              )}
            </Button>
          </>
        }
      />
    </section>
  );
}
