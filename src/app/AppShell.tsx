import { AnimatePresence, motion } from "motion/react";
import type { Variants } from "motion/react";
import { useEffect, useState } from "react";
import type { UIEvent } from "react";
import { useTranslation } from "react-i18next";
import { spring, useReducedMotionSafe } from "../design/motion";
import { isMac } from "../design/platform";
import { CommandLogPanel } from "../features/command-log/CommandLogPanel";
import { GraphView } from "../features/graph/GraphView";
import { useCommandLog } from "../features/command-log/store";
import { WelcomeScreen } from "../features/welcome/WelcomeScreen";
import { DETAIL_REGION_ID } from "./regions";
import { Resizer } from "./Resizer";
import { useLayout } from "./store/layout";
import { useTabs } from "./store/tabs";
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

function useToggleShortcut(toggle: () => void) {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const mod = isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!mod || e.shiftKey || e.altKey || e.key.toLowerCase() !== "j") return;
      e.preventDefault();
      if (!e.repeat) toggle();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggle]);
}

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

/**
 * Window layout: translucent toolbar floating over sidebar · main · detail, with the
 * Command Log docked at the bottom. With no Repository Tab open, main shows the
 * Welcome Screen and the sidebar/detail regions are not rendered.
 */
export function AppShell() {
  const { t } = useTranslation();
  const activeId = useTabs((s) => s.activeId);
  const hasTabs = useTabs((s) => s.tabs.length > 0);
  const activeTab = useTabs((s) => s.tabs.find((tab) => tab.id === s.activeId) ?? null);
  const sidebarWidth = useLayout((s) => s.sidebar);
  const detailWidth = useLayout((s) => s.detail);
  const toggleLog = useCommandLog((s) => s.toggle);
  const [scrolled, setScrolled] = useState(false);
  const mac = isMac();

  useToggleShortcut(toggleLog);
  useFitLayoutToWindow();

  function onMainScroll(e: UIEvent<HTMLElement>) {
    const next = e.currentTarget.scrollTop > 0;
    if (next !== scrolled) setScrolled(next);
  }

  return (
    <div className={styles.shell} data-platform={mac ? "mac" : undefined}>
      <Toolbar scrolled={scrolled} />
      <div className={styles.body}>
        {hasTabs && (
          <>
            <aside
              data-testid="sidebar"
              aria-label={t("layout.sidebar")}
              className={styles.sidebar}
              style={{ width: sidebarWidth }}
            />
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
            <GraphView key={activeTab.id} tab={activeTab} onScrolledChange={setScrolled} />
          ) : hasTabs ? null : (
            <WelcomeScreen />
          )}
        </main>
        {hasTabs && (
          <>
            <Resizer region="detail" axis="x" direction={-1} label={t("layout.resizeDetail")} />
            <aside
              data-testid="detail"
              id={DETAIL_REGION_ID}
              tabIndex={-1}
              aria-label={t("layout.detail")}
              className={styles.detail}
              style={{ width: detailWidth }}
            />
          </>
        )}
      </div>
      <CommandLogDock />
    </div>
  );
}
