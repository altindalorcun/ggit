import { AnimatePresence, motion } from "motion/react";
import type { Variants } from "motion/react";
import { useEffect, useRef, useState } from "react";
import type { UIEvent } from "react";
import { useTranslation } from "react-i18next";
import { spring, useReducedMotionSafe } from "../design/motion";
import { isMac } from "../design/platform";
import { ActionDialogHost } from "../features/actions/ActionDialogHost";
import { ChangesPanel } from "../features/changes/ChangesPanel";
import { CommandLogPanel } from "../features/command-log/CommandLogPanel";
import { CommitDetailPanel } from "../features/commit-detail/CommitDetailPanel";
import { GitStatusBanner } from "../features/git/GitStatusBanner";
import { useDiffView } from "../features/commit-detail/diffStore";
import { DiffView } from "../features/commit-detail/DiffView";
import { ConflictView } from "../features/conflicts/ConflictView";
import { GraphView } from "../features/graph/GraphView";
import { useSelectedCommit, WIP } from "../features/graph/selection";
import { MergeBanner } from "../features/merge/MergeBanner";
import { PaletteHost } from "../features/palette/CommandPalette";
import { useCommandLog } from "../features/command-log/store";
import { RefsSidebar } from "../features/sidebar/RefsSidebar";
import { KeptPracticeDialog } from "../features/tutorial/KeptPracticeDialog";
import { TutorialPanel } from "../features/tutorial/TutorialPanel";
import { RepoDialogHost } from "../features/welcome/RepoDialogHost";
import { WelcomeScreen } from "../features/welcome/WelcomeScreen";
import { DETAIL_REGION_ID } from "./regions";
import { Resizer } from "./Resizer";
import { useLayout } from "./store/layout";
import { NEW_TAB_ID, useTabs } from "./store/tabs";
import type { RepoTab } from "./store/tabs";
import { REPO_PANEL_ID, tabElementId } from "./TabBar";
import { COMMAND_LOG_REGION_ID, Toolbar } from "./Toolbar";
import styles from "./AppShell.module.css";

/**
 * The dock grows from the window's bottom edge and collapses back into it: the same
 * path both ways. `height: auto` once open, so resizing tracks the pointer 1:1.
 * Reduced motion keeps only the opacity cross-fade.
 */
const dock: Variants = {
  closed: { height: 0, opacity: 0, transition: spring.default },
  open: { height: "auto", opacity: 1, transition: spring.default },
};

/** Keeps panel sizes inside the window: on mount (covers rehydrated sizes) and on resize. */
function useFitLayoutToWindow() {
  useEffect(() => {
    const fit = () => useLayout.getState().fitToWindow();
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
}

function CommandLogDock() {
  const { t } = useTranslation();
  const open = useCommandLog((s) => s.open);
  const height = useLayout((s) => s.commandLog);
  const variants = useReducedMotionSafe(dock);

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          key="command-log"
          data-testid="command-log"
          className={styles.dock}
          variants={variants}
          initial="closed"
          animate="open"
          exit="closed"
        >
          <Resizer
            region="commandLog"
            axis="y"
            direction={-1}
            label={t("layout.resizeCommandLog")}
          />
          <div className={styles.dockInner} style={{ height }}>
            <CommandLogPanel id={COMMAND_LOG_REGION_ID} />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

interface RepoMainProps {
  tab: RepoTab;
  onScrolledChange(scrolled: boolean): void;
}

/**
 * The main region of a Repository Tab: the commit graph, with a file diff (or, for a
 * conflicted file, the Conflict View) laid over it.
 * The graph stays mounted (hidden and inert) under the diff, so returning to it keeps
 * its scroll position and selection. A diff belongs to one tab and commit: switching
 * tabs or selecting another commit closes it. While a merge (or another operation) is in
 * progress, a banner hangs under the toolbar and the graph's rows start below it.
 */
function RepoMain({ tab, onScrolledChange }: RepoMainProps) {
  const open = useDiffView((s) => s.open);
  const close = useDiffView((s) => s.close);
  const selectedId = useSelectedCommit(tab.id);
  const diff = open && open.tabId === tab.id && open.commitId === selectedId ? open : null;
  const [bannerHeight, setBannerHeight] = useState(0);
  const graphLayer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open && !diff) close();
  }, [open, diff, close]);

  return (
    <>
      <div
        ref={graphLayer}
        className={styles.graphLayer}
        inert={diff !== null}
        data-hidden={diff ? "" : undefined}
      >
        <MergeBanner tab={tab} onHeightChange={setBannerHeight} insetHost={graphLayer} />
        <GraphView tab={tab} topInset={bannerHeight} onScrolledChange={onScrolledChange} />
      </div>
      <GitStatusBanner />
      {diff?.conflict ? (
        <ConflictView key={`conflict:${diff.path}`} tab={tab} path={diff.path} onClose={close} />
      ) : (
        diff && (
          <DiffView
            key={`${diff.commitId}:${diff.side ?? ""}:${diff.path}`}
            tab={tab}
            commitId={diff.commitId}
            path={diff.path}
            side={diff.side}
            onClose={close}
          />
        )
      )}
    </>
  );
}

/** The detail region: the Changes panel for the WIP row, else the selected commit. */
function RepoDetail({ tab }: { tab: RepoTab }) {
  const wip = useSelectedCommit(tab.id) === WIP;
  return wip ? <ChangesPanel tab={tab} /> : <CommitDetailPanel tab={tab} />;
}

/**
 * Window layout: translucent toolbar floating over sidebar · main · detail, with the
 * Command Log docked at the bottom. With no Repository Tab open, or the New Tab active,
 * main shows the Welcome Screen and the sidebar/detail regions are not rendered.
 */
export function AppShell() {
  const { t } = useTranslation();
  const activeId = useTabs((s) => s.activeId);
  const hasTabs = useTabs((s) => s.tabs.length > 0);
  const newTabActive = activeId === NEW_TAB_ID;
  const repoChrome = hasTabs && !newTabActive;
  const activeTab = useTabs((s) => s.tabs.find((tab) => tab.id === s.activeId) ?? null);
  const sidebarWidth = useLayout((s) => s.sidebar);
  const detailWidth = useLayout((s) => s.detail);
  const diffOpen = useDiffView((s) => s.open !== null);
  const [scrolled, setScrolled] = useState(false);
  const mac = isMac();

  useFitLayoutToWindow();

  function onMainScroll(e: UIEvent<HTMLElement>) {
    const next = e.currentTarget.scrollTop > 0;
    if (next !== scrolled) setScrolled(next);
  }

  return (
    <div className={styles.shell} data-platform={mac ? "mac" : undefined}>
      {/* The diff has its own header under the toolbar: no scroll-edge hairline over it */}
      <Toolbar scrolled={scrolled && !diffOpen} />
      <div className={styles.body}>
        {repoChrome && (
          <>
            <aside
              data-testid="sidebar"
              aria-label={t("layout.sidebar")}
              className={styles.sidebar}
              style={{ width: sidebarWidth }}
            >
              {activeTab && <RefsSidebar key={activeTab.id} tab={activeTab} />}
            </aside>
            <Resizer region="sidebar" axis="x" direction={1} label={t("layout.resizeSidebar")} />
          </>
        )}
        <main
          data-testid="main"
          className={styles.main}
          data-content={activeTab ? "graph" : undefined}
          onScroll={onMainScroll}
          {...(hasTabs && activeId
            ? { id: REPO_PANEL_ID, role: "tabpanel", "aria-labelledby": tabElementId(activeId) }
            : {})}
        >
          {activeTab ? (
            <RepoMain key={activeTab.id} tab={activeTab} onScrolledChange={setScrolled} />
          ) : newTabActive || !hasTabs ? (
            <WelcomeScreen />
          ) : null}
        </main>
        {repoChrome && (
          <>
            <Resizer region="detail" axis="x" direction={-1} label={t("layout.resizeDetail")} />
            <aside
              data-testid="detail"
              id={DETAIL_REGION_ID}
              tabIndex={-1}
              aria-label={t("layout.detail")}
              className={styles.detail}
              style={{ width: detailWidth }}
            >
              {activeTab && <RepoDetail key={activeTab.id} tab={activeTab} />}
            </aside>
          </>
        )}
        {/* Over the graph's bottom-right corner, clear of the detail column */}
        <TutorialPanel right={repoChrome ? detailWidth + 1 : 0} />
      </div>
      <CommandLogDock />
      <KeptPracticeDialog />
      <PaletteHost />
      <ActionDialogHost />
      <RepoDialogHost />
    </div>
  );
}
