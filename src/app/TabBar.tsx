import { X } from "lucide-react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useTabs } from "./store/tabs";
import styles from "./TabBar.module.css";

export const REPO_PANEL_ID = "repo-panel";

export function tabElementId(tabId: string): string {
  return `${tabId}-tab`;
}

/** Repository Tabs. Arrow keys move between tabs (roving tabindex), Home/End jump. */
export function TabBar() {
  const { t } = useTranslation();
  const tabs = useTabs((s) => s.tabs);
  const activeId = useTabs((s) => s.activeId);
  const activate = useTabs((s) => s.activate);
  const closeTab = useTabs((s) => s.closeTab);

  if (tabs.length === 0) return null;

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
    activate(id);
    document.getElementById(tabElementId(id))?.focus();
  }

  return (
    <div
      role="tablist"
      aria-label={t("tabs.label")}
      className={styles.tablist}
      onKeyDown={onKeyDown}
      data-tauri-drag-region
    >
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <div
            key={tab.id}
            role="presentation"
            className={styles.tab}
            data-active={active || undefined}
          >
            <button
              type="button"
              role="tab"
              id={tabElementId(tab.id)}
              aria-selected={active}
              aria-controls={REPO_PANEL_ID}
              tabIndex={active ? 0 : -1}
              title={tab.path}
              className={styles.tabButton}
              onClick={() => activate(tab.id)}
            >
              <span className={styles.name}>{tab.name}</span>
            </button>
            <button
              type="button"
              aria-label={t("tabs.close", { name: tab.name })}
              tabIndex={active ? 0 : -1}
              className={styles.close}
              onClick={() => closeTab(tab.id)}
            >
              <X aria-hidden="true" size={12} strokeWidth={2} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
