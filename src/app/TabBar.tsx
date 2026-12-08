import { Plus, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "../design/primitives";
import { leaveTabDiff } from "../features/commit-detail/diffStore";
import { closeRepositoryTab } from "../features/repo/useOpenRepository";
import { useTutorial } from "../features/tutorial/store";
import { WELCOME_FIRST_ACTION_ID } from "../features/welcome/ids";
import { showNewTab } from "../features/welcome/newTab";
import { SHORTCUTS } from "./shortcuts";
import { NEW_TAB_ID, useTabs } from "./store/tabs";
import styles from "./TabBar.module.css";

export const REPO_PANEL_ID = "repo-panel";

export function tabElementId(tabId: string): string {
  return `${tabId}-tab`;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** One tab on the bar: a Repository Tab or the New Tab. */
interface TabItem {
  id: string;
  name: string;
  /** Hover text: the repository's path. */
  title?: string;
  /** The Tutorial's Practice Repository. */
  practice?: boolean;
  closeLabel: string;
  /** Closes the tab; returns whether one was closed. */
  close(): boolean;
}

/**
 * Repository Tabs, the New Tab among them, and "+" to open the New Tab. Arrow keys move
 * between tabs (roving tabindex), Home/End jump.
 */
export function TabBar() {
  const { t } = useTranslation();
  const repoTabs = useTabs((s) => s.tabs);
  const newTab = useTabs((s) => s.newTab);
  const activeId = useTabs((s) => s.activeId);
  const activate = useTabs((s) => s.activate);
  const closeNewTab = useTabs((s) => s.closeNewTab);
  const restoring = useTabs((s) => s.restoring);
  const practiceDir = useTutorial((s) => s.practice?.projectDir ?? null);
  const focusAfterClose = useRef(false);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState({ start: false, end: false });
  const tabCount = repoTabs.length + (newTab ? 1 : 0);

  // Edge fades show only on a side that has hidden tabs.
  const updateFade = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const start = el.scrollLeft > 0;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setFade((f) => (f.start === start && f.end === end ? f : { start, end }));
  }, []);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    updateFade();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateFade);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tabCount, updateFade]);

  // A vertical wheel delta scrolls the strip sideways. Native listener: React's onWheel is
  // passive and could not cancel the page-level scroll.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
      updateFade();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [tabCount, updateFade]);

  // The active tab stays visible however it became active (click, arrows, ⌘1-9).
  useEffect(() => {
    if (!activeId) return;
    document.getElementById(tabElementId(activeId))?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [activeId, tabCount]);

  // After a keyboard close, focus follows the newly active tab (or the Welcome Screen).
  useEffect(() => {
    if (!focusAfterClose.current) return;
    focusAfterClose.current = false;
    const target = activeId
      ? document.getElementById(tabElementId(activeId))
      : document.getElementById(WELCOME_FIRST_ACTION_ID);
    target?.focus();
  }, [repoTabs, newTab, activeId]);

  if (repoTabs.length === 0) return null;

  /**
   * Activates `id`, then runs `then`. Leaving the active tab takes its open diff away, so
   * an unsaved conflict result asks first.
   */
  function goTo(id: string, then?: () => void) {
    const go = () => {
      activate(id);
      then?.();
    };
    if (activeId === null || id === activeId) go();
    else leaveTabDiff(activeId, go);
  }

  const tabs: TabItem[] = repoTabs.map((tab) => ({
    id: tab.id,
    name: tab.name,
    title: tab.path,
    practice: tab.path === practiceDir,
    closeLabel: t("tabs.close", { name: tab.name }),
    close: () => closeRepositoryTab(tab.id),
  }));
  if (newTab) {
    tabs.splice(Math.min(newTab.index, tabs.length), 0, {
      id: NEW_TAB_ID,
      name: t("tabs.newTab"),
      closeLabel: t("tabs.closeNewTab"),
      close: () => {
        closeNewTab();
        return true;
      },
    });
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex((tab) => tab.id === activeId);
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (
      next === null ||
      !(e.target instanceof HTMLElement) ||
      e.target.getAttribute("role") !== "tab"
    )
      return;
    e.preventDefault();
    const id = tabs[next].id;
    goTo(id, () => document.getElementById(tabElementId(id))?.focus());
  }

  // Close buttons live in a sibling layer stacked over the tablist (same grid tracks), so the
  // tablist owns only role="tab" elements.
  const columns = { gridTemplateColumns: `repeat(${tabs.length}, minmax(72px, 180px))` };

  return (
    <div className={styles.strip} data-tauri-drag-region>
      <div
        ref={scroller}
        className={styles.stack}
        data-fade-start={fade.start || undefined}
        data-fade-end={fade.end || undefined}
        onScroll={updateFade}
      >
        {/* Roving tabindex lives on the tabs; the tablist only handles arrow-key delegation. */}
        {/* eslint-disable-next-line jsx-a11y/interactive-supports-focus */}
        <div
          role="tablist"
          aria-label={restoring ? t("tabs.restoring") : t("tabs.label")}
          aria-busy={restoring || undefined}
          className={styles.tablist}
          style={columns}
          onKeyDown={onKeyDown}
        >
          {tabs.map((tab) => {
            const active = tab.id === activeId;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={tabElementId(tab.id)}
                aria-selected={active}
                aria-controls={REPO_PANEL_ID}
                tabIndex={active ? 0 : -1}
                title={tab.title}
                className={styles.tab}
                data-active={active || undefined}
                data-practice={tab.practice || undefined}
                data-hover={hoverId === tab.id || undefined}
                data-restoring={restoring || undefined}
                onClick={() => goTo(tab.id)}
                onPointerEnter={() => setHoverId(tab.id)}
                onPointerLeave={() => setHoverId(null)}
              >
                <span className={styles.name}>{tab.name}</span>
                {tab.practice && (
                  <span className={styles.badge}>{t("tutorial.practiceBadge")}</span>
                )}
              </button>
            );
          })}
        </div>
        <div className={styles.closeLayer} style={columns}>
          {tabs.map((tab) => {
            const active = tab.id === activeId;
            return (
              <button
                key={tab.id}
                type="button"
                aria-label={tab.closeLabel}
                tabIndex={active ? 0 : -1}
                className={styles.close}
                data-visible={active || hoverId === tab.id || undefined}
                onPointerEnter={() => setHoverId(tab.id)}
                onPointerLeave={() => setHoverId(null)}
                onClick={(e) => {
                  // Keyboard activation (detail 0) leaves focus on the button being removed:
                  // hand it to the new active tab. Mouse closes leave focus alone.
                  const wasFocused = e.detail === 0 && document.activeElement === e.currentTarget;
                  const closed = tab.close();
                  focusAfterClose.current = closed && wasFocused;
                }}
              >
                <X aria-hidden="true" size={12} strokeWidth={2} />
              </button>
            );
          })}
        </div>
      </div>
      <IconButton
        icon={Plus}
        size="sm"
        label={t("tabs.newTab")}
        shortcut={SHORTCUTS.newTab}
        className={styles.add}
        onClick={showNewTab}
      />
    </div>
  );
}
