import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowLeft, FileWarning } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import { Button, IconButton, Tooltip } from "../../design/primitives";
import type { DiffLine } from "../../ipc/bindings/DiffLine";
import type { DiffSide } from "../../ipc/bindings/DiffSide";
import type { FileDiff } from "../../ipc/bindings/FileDiff";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import { toIpcError } from "../../ipc/errors";
import {
  planDiscardHunk,
  planStage,
  planStageHunk,
  planUnstage,
  planUnstageHunk,
} from "../../ipc/repo";
import { describeCommand } from "../actions/commandText";
import { useGitAction } from "../actions/useGitAction";
import { unstagePaths, useStatus } from "../changes/useStatus";
import { ChangeCounts, StatusIcon } from "./FileList";
import { splitHighlights, splitPath } from "./format";
import { useCommitDetail, useFileDiff, useWorktreeDiff } from "./queries";
import styles from "./DiffView.module.css";

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable ||
    // jsdom and older engines lack isContentEditable: read the attribute as well.
    (target.closest("[contenteditable]")?.getAttribute("contenteditable") ?? "false") !== "false"
  );
}

/** Above this many lines the diff renders only the rows in view. */
export const VIRTUALIZE_ABOVE = 1000;
const ROW_HEIGHT = 20;
/** A hunk header carrying Stage / Unstage / Discard buttons (working-copy diffs). */
const ACTION_HUNK_HEIGHT = 28;
/** Hunk headers after the first sit below an 8px gap (see `.hunk` in the CSS). */
const HUNK_GAP = 8;
const OVERSCAN = 20;
const TAB_SIZE = 4;
const SIGN: Record<DiffLine["kind"], string> = { context: " ", add: "+", del: "−" };

type Row =
  | { type: "hunk"; key: string; index: number; header: string }
  | { type: "line"; key: string; line: DiffLine };

interface Layout {
  rows: Row[];
  lineCount: number;
  /** Widest line in monospace columns (tabs counted at full width). */
  columns: number;
  /** Digits of the largest line number. */
  digits: number;
}

function columnsOf(text: string): number {
  let n = 0;
  for (const ch of text) n += ch === "\t" ? TAB_SIZE : 1;
  return n;
}

function layoutOf(diff: FileDiff): Layout {
  const rows: Row[] = [];
  let lineCount = 0;
  let columns = 0;
  let maxNo = 0;
  diff.hunks.forEach((hunk, h) => {
    rows.push({ type: "hunk", key: `h${h}`, index: h, header: hunk.header });
    columns = Math.max(columns, columnsOf(hunk.header));
    // A truncated last hunk may hold fewer lines than its header counts: trust `lines`.
    hunk.lines.forEach((line, i) => {
      rows.push({ type: "line", key: `h${h}l${i}`, line });
      lineCount++;
      columns = Math.max(columns, columnsOf(line.text));
      maxNo = Math.max(maxNo, line.oldNo ?? 0, line.newNo ?? 0);
    });
  });
  return { rows, lineCount, columns, digits: Math.max(2, String(maxNo).length) };
}

/** Height of a row's slot, the gap above a later hunk header included. */
function slotHeight(row: Row, withActions: boolean): number {
  if (row.type === "line") return ROW_HEIGHT;
  return (withActions ? ACTION_HUNK_HEIGHT : ROW_HEIGHT) + (row.index > 0 ? HUNK_GAP : 0);
}

/**
 * Top of hunk `h`'s header, in px from the top of the diff content (row heights are
 * fixed, so this holds for plain and virtualized rendering alike).
 */
export function hunkTop(diff: FileDiff, h: number, withActions: boolean): number {
  const header = withActions ? ACTION_HUNK_HEIGHT : ROW_HEIGHT;
  let top = 0;
  diff.hunks.forEach((hunk, k) => {
    if (k >= h) return;
    top += (k > 0 ? HUNK_GAP : 0) + header + hunk.lines.length * ROW_HEIGHT;
  });
  return top + (h > 0 ? HUNK_GAP : 0);
}

type RenderHunkActions = (index: number) => ReactNode;

const DiffRow = memo(function DiffRow({
  row,
  style,
  renderHunkActions,
}: {
  row: Row;
  style?: CSSProperties;
  renderHunkActions?: RenderHunkActions;
}) {
  const { t } = useTranslation();
  if (row.type === "hunk") {
    const withActions = renderHunkActions !== undefined;
    return (
      <div
        className={styles.hunk}
        data-first={row.index === 0 ? "" : undefined}
        data-actions={withActions ? "" : undefined}
        style={style}
        role={withActions ? "group" : undefined}
        aria-label={withActions ? t("diff.hunk", { header: row.header }) : undefined}
      >
        <span className={styles.hunkText}>{row.header}</span>
        {withActions && <span className={styles.hunkActions}>{renderHunkActions(row.index)}</span>}
      </div>
    );
  }
  const { line } = row;
  return (
    <div className={styles.line} data-kind={line.kind} style={style}>
      <span className={styles.gutter}>
        <span className={styles.no} data-testid="old-no">
          {line.oldNo ?? ""}
        </span>
        <span className={styles.no} data-testid="new-no">
          {line.newNo ?? ""}
        </span>
        <span className={styles.sign} aria-hidden="true">
          {SIGN[line.kind]}
        </span>
      </span>
      <span className={styles.text} data-testid="text">
        {splitHighlights(line.text, line.highlights).map((run, i) =>
          run.mark ? (
            <mark key={i} className={styles.mark}>
              {run.text}
            </mark>
          ) : (
            <span key={i}>{run.text}</span>
          ),
        )}
      </span>
    </div>
  );
});

function Notice({ children }: { children: string }) {
  return (
    <div className={styles.notice}>
      <FileWarning aria-hidden="true" size={16} strokeWidth={1.75} className={styles.noticeIcon} />
      <p>{children}</p>
    </div>
  );
}

function VirtualRows({
  rows,
  scroller,
  width,
  renderHunkActions,
}: {
  rows: Row[];
  scroller: HTMLDivElement | null;
  width: string;
  renderHunkActions?: RenderHunkActions;
}) {
  const withActions = renderHunkActions !== undefined;
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller,
    estimateSize: (i) => {
      const row = rows[i];
      return row ? slotHeight(row, withActions) : ROW_HEIGHT;
    },
    overscan: OVERSCAN,
    useFlushSync: false,
  });
  return (
    <div className={styles.virtual} style={{ height: virtualizer.getTotalSize(), width }}>
      {virtualizer.getVirtualItems().map((item) => {
        const row = rows[item.index];
        return row ? (
          <DiffRow
            key={row.key}
            row={row}
            renderHunkActions={renderHunkActions}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              transform: `translateY(${item.start}px)`,
            }}
          />
        ) : null;
      })}
    </div>
  );
}

interface DiffBodyProps {
  diff: FileDiff;
  /** Per-hunk controls (working-copy diffs); hunk headers grow to hold them. */
  renderHunkActions?: RenderHunkActions;
  /** Receives the scroll container (for keeping a hunk in place across refetches). */
  scrollerRef?: RefObject<HTMLDivElement | null>;
  /** Shown instead of "No content changes." for a diff without hunks. */
  emptyText?: string;
}

function DiffBody({ diff, renderHunkActions, scrollerRef, emptyText }: DiffBodyProps) {
  const { t } = useTranslation();
  // State, not a ref: the virtualizer (a child) must re-measure once the scroller exists.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const layout = useMemo(() => layoutOf(diff), [diff]);

  useLayoutEffect(() => {
    if (scrollerRef) scrollerRef.current = scroller;
  }, [scroller, scrollerRef]);

  if (diff.tooLarge) return <Notice>{t("diff.tooLarge")}</Notice>;
  if (diff.binary) return <Notice>{t("diff.binary")}</Notice>;
  if (layout.rows.length === 0) return <Notice>{emptyText ?? t("diff.empty")}</Notice>;

  // Gutters: two right-aligned numbers plus padding; text: widest line plus breathing room.
  const vars = { "--digits": `${layout.digits}ch` } as CSSProperties;
  const width = `max(100%, calc(${layout.digits * 2 + 3 + layout.columns}ch + 64px))`;
  const virtual = layout.lineCount > VIRTUALIZE_ABOVE;

  return (
    <div
      ref={setScroller}
      className={styles.scroller}
      style={vars}
      tabIndex={0}
      data-testid="diff-scroller"
    >
      {virtual ? (
        <VirtualRows
          rows={layout.rows}
          scroller={scroller}
          width={width}
          renderHunkActions={renderHunkActions}
        />
      ) : (
        <div className={styles.flow} style={{ minWidth: width }}>
          {layout.rows.map((row) => (
            <DiffRow key={row.key} row={row} renderHunkActions={renderHunkActions} />
          ))}
        </div>
      )}
      {diff.truncated && (
        <p className={styles.truncated} style={{ minWidth: width }}>
          {t("diff.truncated")}
        </p>
      )}
    </div>
  );
}

function DiffSkeleton() {
  const { t } = useTranslation();
  return (
    <div className={styles.skeletons}>
      <span role="status" className={styles.srOnly}>
        {t("diff.loading")}
      </span>
      {[46, 70, 58, 82, 38, 64, 52].map((w, i) => (
        <span key={i} className={styles.skeleton} style={{ width: `${w}%` }} aria-hidden="true" />
      ))}
    </div>
  );
}

/** Loading, error or the diff itself. */
function QueryBody({
  query,
  render,
}: {
  query: { data?: FileDiff; error: unknown; refetch(): unknown };
  render(diff: FileDiff): ReactNode;
}) {
  const { t } = useTranslation();
  if (query.error) {
    return (
      <div className={styles.error} role="alert">
        <p>{t("diff.loadFailed", { message: toIpcError(query.error).message })}</p>
        <Button size="sm" onClick={() => void query.refetch()}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  if (!query.data) return <DiffSkeleton />;
  return render(query.data);
}

/** Esc closes (unless a dialog, a text field or an IME owns it); focus in, then back out. */
function useDiffFocus(onClose: () => void) {
  const viewRef = useRef<HTMLElement | null>(null);
  const latestClose = useRef(onClose);
  useLayoutEffect(() => {
    latestClose.current = onClose;
  });

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // Dialogs and tooltips (Radix) prevent the Esc they consume; IME composition and
      // text fields own their Esc too.
      if (e.key !== "Escape" || e.defaultPrevented || e.repeat || e.isComposing) return;
      if (isEditable(e.target)) return;
      e.preventDefault();
      latestClose.current();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Take focus on open; hand it back to whatever opened the diff when it closes.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    viewRef.current?.focus({ preventScroll: true });
    return () => {
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  return viewRef;
}

interface FrameProps {
  path: string;
  onClose(): void;
  /** Between the back button and the file name (the status icon). */
  lead?: ReactNode;
  /** After the file name (counts, side, file actions). */
  trail?: ReactNode;
  children: ReactNode;
}

function DiffFrame({ path, onClose, lead, trail, children }: FrameProps) {
  const { t } = useTranslation();
  const viewRef = useDiffFocus(onClose);
  const { dir, name } = splitPath(path);
  return (
    <section
      ref={viewRef}
      data-testid="diff-view"
      className={styles.view}
      aria-label={t("diff.label", { path })}
      tabIndex={-1}
    >
      <header className={styles.bar}>
        <IconButton icon={ArrowLeft} label={t("diff.back")} shortcut="Escape" onClick={onClose} />
        {lead}
        <h2 className={styles.title}>
          <span className={styles.name}>{name}</span>
          {dir && <span className={styles.dir}>{dir.replace(/\/$/, "")}</span>}
        </h2>
        {trail}
      </header>
      {children}
    </section>
  );
}

function CommitDiff({ tab, commitId, path, onClose }: Omit<DiffViewProps, "side">) {
  const query = useFileDiff(tab.repoId, commitId, path);
  const detail = useCommitDetail(tab.repoId, commitId);
  const file = detail.data?.files.find((f) => f.path === path);
  return (
    <DiffFrame
      path={path}
      onClose={onClose}
      lead={file && <StatusIcon status={file.status} />}
      trail={
        file && (
          <span className={styles.counts}>
            <ChangeCounts file={file} />
          </span>
        )
      }
    >
      <QueryBody query={query} render={(diff) => <DiffBody diff={diff} />} />
    </DiffFrame>
  );
}

/** Where the acted-on hunk sat, to put its successor back there once the diff refetches. */
interface ScrollAnchor {
  hunk: number;
  /** Header top minus scrollTop when the action started. */
  offset: number;
  /** `dataUpdatedAt` when armed: only a later fetch restores. */
  armedAt: number;
}

function WorktreeDiff({ tab, path, side, onClose }: DiffViewProps & { side: DiffSide }) {
  const { t } = useTranslation();
  const repoId = tab.repoId;
  const id = repoId ?? "";
  const query = useWorktreeDiff(repoId, path, side);
  const status = useStatus(repoId);
  const { run, disabled } = useGitAction(repoId);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const anchor = useRef<ScrollAnchor | null>(null);

  const entries =
    side === "staged"
      ? status.data?.staged
      : side === "untracked"
        ? status.data?.untracked
        : status.data?.unstaged;
  const entry = entries?.find((e) => e.path === path);

  const { data, dataUpdatedAt } = query;

  // After an action the diff refetches: keep the acted hunk's position (its successor,
  // clamped to the hunks left) instead of jumping. No animation.
  useLayoutEffect(() => {
    const a = anchor.current;
    const scroller = scrollerRef.current;
    if (!a || !data || dataUpdatedAt <= a.armedAt) return;
    anchor.current = null;
    if (!scroller || data.hunks.length === 0) return;
    const h = Math.min(a.hunk, data.hunks.length - 1);
    scroller.scrollTop = Math.max(0, hunkTop(data, h, true) - a.offset);
  }, [data, dataUpdatedAt]);

  function onHunk(h: number, makePlan: () => Promise<OpPlanView>) {
    const scroller = scrollerRef.current;
    if (data && scroller) {
      anchor.current = {
        hunk: h,
        offset: hunkTop(data, h, true) - scroller.scrollTop,
        armedAt: dataUpdatedAt,
      };
    }
    void run(makePlan).then((outcome) => {
      // Nothing ran: nothing will refetch for this action.
      if (outcome === null || typeof outcome === "string") anchor.current = null;
    });
  }

  const renderHunkActions = (h: number) => {
    const header = data?.hunks[h]?.header ?? "";
    if (side === "staged") {
      return (
        <Tooltip content={t("diff.unstageHunkHint")} command={describeCommand("unstageHunk")}>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => onHunk(h, () => planUnstageHunk(id, path, h, header))}
          >
            {t("diff.unstageHunk")}
          </Button>
        </Tooltip>
      );
    }
    return (
      <>
        {side === "unstaged" && (
          <Tooltip content={t("diff.discardHunkHint")} command={describeCommand("discardHunk")}>
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => onHunk(h, () => planDiscardHunk(id, path, h, header))}
            >
              {t("diff.discardHunk")}
            </Button>
          </Tooltip>
        )}
        <Tooltip content={t("diff.stageHunkHint")} command={describeCommand("stageHunk")}>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => onHunk(h, () => planStageHunk(id, path, side, h, header))}
          >
            {t("diff.stageHunk")}
          </Button>
        </Tooltip>
      </>
    );
  };

  const fileAction =
    side === "staged" ? (
      <Tooltip content={t("changes.unstageHint")} command={describeCommand("unstage")}>
        <Button
          size="sm"
          disabled={disabled}
          onClick={() => void run(() => planUnstage(id, entry ? unstagePaths([entry]) : [path]))}
        >
          {t("diff.unstageFile")}
        </Button>
      </Tooltip>
    ) : (
      <Tooltip content={t("changes.stageHint")} command={describeCommand("stage")}>
        <Button size="sm" disabled={disabled} onClick={() => void run(() => planStage(id, [path]))}>
          {t("diff.stageFile")}
        </Button>
      </Tooltip>
    );

  return (
    <DiffFrame
      path={path}
      onClose={onClose}
      lead={entry && <StatusIcon status={entry.kind} />}
      trail={
        <>
          <span className={styles.side}>{t(`diff.side.${side}`)}</span>
          {fileAction}
        </>
      }
    >
      <QueryBody
        query={query}
        render={(diff) => (
          <DiffBody
            diff={diff}
            renderHunkActions={renderHunkActions}
            scrollerRef={scrollerRef}
            emptyText={t(`diff.noneLeft.${side}`)}
          />
        )}
      />
    </DiffFrame>
  );
}

export interface DiffViewProps {
  tab: RepoTab;
  /** The commit, or `WIP` for a working-copy diff (with `side`). */
  commitId: string;
  path: string;
  /** Working-copy diff of this side: per-hunk Stage / Unstage / Discard. */
  side?: DiffSide;
  /** Back to the graph (back button or Esc). */
  onClose(): void;
}

/**
 * One file's diff, shown over the graph: a commit's, or the working copy's staged,
 * unstaged or untracked changes with per-hunk actions. Render with a per-file `key`.
 */
export function DiffView(props: DiffViewProps) {
  const { side } = props;
  return side === undefined ? <CommitDiff {...props} /> : <WorktreeDiff {...props} side={side} />;
}
