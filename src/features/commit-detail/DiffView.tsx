import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowLeft, FileWarning } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import { Button, IconButton } from "../../design/primitives";
import type { DiffLine } from "../../ipc/bindings/DiffLine";
import type { FileDiff } from "../../ipc/bindings/FileDiff";
import { toIpcError } from "../../ipc/errors";
import { ChangeCounts, StatusIcon } from "./FileList";
import { splitHighlights, splitPath } from "./format";
import { useCommitDetail, useFileDiff } from "./queries";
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
/** Hunk headers after the first sit below an 8px gap (see `.hunk` in the CSS). */
const HUNK_GAP = 8;
const FIRST_HUNK = "h0";
const OVERSCAN = 20;
const TAB_SIZE = 4;
const SIGN: Record<DiffLine["kind"], string> = { context: " ", add: "+", del: "−" };

type Row =
  { type: "hunk"; key: string; header: string } | { type: "line"; key: string; line: DiffLine };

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
    rows.push({ type: "hunk", key: `h${h}`, header: hunk.header });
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

const DiffRow = memo(function DiffRow({ row, style }: { row: Row; style?: CSSProperties }) {
  if (row.type === "hunk") {
    return (
      <div
        className={styles.hunk}
        data-first={row.key === FIRST_HUNK ? "" : undefined}
        style={style}
      >
        <span className={styles.hunkText}>{row.header}</span>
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
}: {
  rows: Row[];
  scroller: HTMLDivElement | null;
  width: string;
}) {
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller,
    estimateSize: (i) => {
      const row = rows[i];
      return row?.type === "hunk" && row.key !== FIRST_HUNK ? ROW_HEIGHT + HUNK_GAP : ROW_HEIGHT;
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

function DiffBody({ diff }: { diff: FileDiff }) {
  const { t } = useTranslation();
  // State, not a ref: the virtualizer (a child) must re-measure once the scroller exists.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const layout = useMemo(() => layoutOf(diff), [diff]);

  if (diff.tooLarge) return <Notice>{t("diff.tooLarge")}</Notice>;
  if (diff.binary) return <Notice>{t("diff.binary")}</Notice>;
  if (layout.rows.length === 0) return <Notice>{t("diff.empty")}</Notice>;

  // Gutters: two right-aligned numbers plus padding; text: widest line plus breathing room.
  const vars = { "--digits": `${layout.digits}ch` } as CSSProperties;
  const width = `max(100%, calc(${layout.digits * 2 + 3 + layout.columns}ch + 64px))`;
  const virtual = layout.lineCount > VIRTUALIZE_ABOVE;

  return (
    <div ref={setScroller} className={styles.scroller} style={vars} tabIndex={0}>
      {virtual ? (
        <VirtualRows rows={layout.rows} scroller={scroller} width={width} />
      ) : (
        <div className={styles.flow} style={{ minWidth: width }}>
          {layout.rows.map((row) => (
            <DiffRow key={row.key} row={row} />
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

export interface DiffViewProps {
  tab: RepoTab;
  commitId: string;
  path: string;
  /** Back to the graph (back button or Esc). */
  onClose(): void;
}

/** One file's diff in a commit, shown over the graph. Render with a per-file `key`. */
export function DiffView({ tab, commitId, path, onClose }: DiffViewProps) {
  const { t } = useTranslation();
  const query = useFileDiff(tab.repoId, commitId, path);
  const detail = useCommitDetail(tab.repoId, commitId);
  const file = detail.data?.files.find((f) => f.path === path);
  const viewRef = useRef<HTMLElement | null>(null);
  const { dir, name } = splitPath(path);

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

  let body;
  if (query.error) {
    body = (
      <div className={styles.error} role="alert">
        <p>{t("diff.loadFailed", { message: toIpcError(query.error).message })}</p>
        <Button size="sm" onClick={() => void query.refetch()}>
          {t("common.retry")}
        </Button>
      </div>
    );
  } else if (!query.data) {
    body = <DiffSkeleton />;
  } else {
    body = <DiffBody diff={query.data} />;
  }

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
        {file && <StatusIcon status={file.status} />}
        <h2 className={styles.title}>
          <span className={styles.name}>{name}</span>
          {dir && <span className={styles.dir}>{dir.replace(/\/$/, "")}</span>}
        </h2>
        {file && (
          <span className={styles.counts}>
            <ChangeCounts file={file} />
          </span>
        )}
      </header>
      {body}
    </section>
  );
}
