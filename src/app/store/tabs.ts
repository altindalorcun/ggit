import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { RepoSummary } from "../../ipc/bindings/RepoSummary";

export const TABS_STORAGE_KEY = "ggit.tabs.v1";

/** One open repository within the window (GLOSSARY: Repository Tab). */
export interface RepoTab {
  /** UI-only, derived from the canonical path. */
  id: string;
  /**
   * Backend handle (`RepoSummary.id`). `null` for persisted tabs until startup restore has
   * opened them: anything that queries the backend (graph, refs, ...) MUST gate on non-null.
   */
  repoId: string | null;
  path: string;
  /** Last path segment, shown on the tab. HEAD comes from the refs query, not the tab. */
  name: string;
}

/**
 * `activeId` while the New Tab is active. Not a `RepoTab` id (those are `tab:<path>`), so
 * anything looking the active Repository Tab up in `tabs` finds none.
 */
export const NEW_TAB_ID = "new-tab";

/**
 * The New Tab: an empty tab showing the Welcome Screen, from which another repository is
 * opened. At most one; UI state only, never persisted.
 */
export interface NewTab {
  /** Where it sits among `tabs`: before `tabs[index]` (clamped to the end). */
  index: number;
  /** The tab that was active when it opened: closing it goes back there. */
  returnTo: string | null;
}

export interface OpenTabOptions {
  /**
   * The open was started from the New Tab: the repository takes its place (or, already
   * open, is activated and the New Tab goes away). Ignored once the New Tab is gone.
   */
  replaceNewTab?: boolean;
}

interface TabsState {
  tabs: RepoTab[];
  /** A `RepoTab` id, `NEW_TAB_ID`, or `null` with no tab open. */
  activeId: string | null;
  /** True while persisted tabs are being re-opened at startup. Never persisted. */
  restoring: boolean;
  /** The New Tab, if open. Never persisted. */
  newTab: NewTab | null;
  /** Opens the repository (or activates it if already open) and returns its tab id. */
  openTab(summary: RepoSummary, options?: OpenTabOptions): string;
  closeTab(id: string): void;
  activate(id: string): void;
  /**
   * Opens the New Tab after the open tabs, or activates it if it is already open. Does
   * nothing with no Repository Tab open: the Welcome Screen is already showing then.
   */
  openNewTab(): void;
  /** Closes the New Tab, going back to the tab that was active before it. */
  closeNewTab(): void;
}

function lastSegment(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Stable, path-derived id: restoring persisted tabs can never collide with new ones. */
export function tabIdFor(path: string): string {
  return `tab:${path}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** Keeps only well-formed, unique-by-path entries from untrusted persisted data. */
function sanitizeTabs(raw: unknown): RepoTab[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RepoTab[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.path !== "string" || entry.path === "") continue;
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    out.push({
      id: tabIdFor(entry.path),
      repoId: null,
      path: entry.path,
      name:
        typeof entry.name === "string" && entry.name !== "" ? entry.name : lastSegment(entry.path),
    });
  }
  return out;
}

export const useTabs = create<TabsState>()(
  persist(
    (set, get) => ({
      tabs: [],
      activeId: null,
      restoring: false,
      newTab: null,

      openTab(summary, options) {
        const id = tabIdFor(summary.path);
        const { tabs, newTab } = get();
        const replace = options?.replaceNewTab === true && newTab !== null;
        const existing = tabs.find((t) => t.id === id);
        if (existing) {
          set((s) => ({
            activeId: existing.id,
            tabs: s.tabs.map((t) => (t.id === existing.id ? { ...t, repoId: summary.id } : t)),
            newTab: replace ? null : s.newTab,
          }));
          return existing.id;
        }
        const tab: RepoTab = {
          id,
          repoId: summary.id,
          path: summary.path,
          name: summary.name || lastSegment(summary.path),
        };
        if (replace) {
          const at = Math.min(newTab.index, tabs.length);
          set({ tabs: [...tabs.slice(0, at), tab, ...tabs.slice(at)], activeId: id, newTab: null });
        } else {
          set((s) => ({ tabs: [...s.tabs, tab], activeId: tab.id }));
        }
        return tab.id;
      },

      closeTab(id) {
        set((s) => {
          const index = s.tabs.findIndex((t) => t.id === id);
          if (index === -1) return s;
          const tabs = s.tabs.filter((t) => t.id !== id);
          // The New Tab keeps its place among the others, and goes with the last one.
          let newTab = s.newTab;
          if (newTab && tabs.length === 0) newTab = null;
          else if (newTab && index < newTab.index) newTab = { ...newTab, index: newTab.index - 1 };
          const gone = newTab === null && s.activeId === NEW_TAB_ID;
          if (s.activeId !== id && !gone) return { tabs, newTab };
          // Prefer the tab that slides into the closed one's place, else its left neighbor.
          const neighbor = tabs[index] ?? tabs[index - 1] ?? null;
          return { tabs, newTab, activeId: neighbor?.id ?? null };
        });
      },

      activate(id) {
        const { tabs, newTab } = get();
        if (tabs.some((t) => t.id === id) || (id === NEW_TAB_ID && newTab !== null)) {
          set({ activeId: id });
        }
      },

      openNewTab() {
        const { tabs, newTab, activeId } = get();
        if (newTab !== null) {
          set({ activeId: NEW_TAB_ID });
          return;
        }
        if (tabs.length === 0) return;
        set({ newTab: { index: tabs.length, returnTo: activeId }, activeId: NEW_TAB_ID });
      },

      closeNewTab() {
        const { tabs, newTab, activeId } = get();
        if (newTab === null) return;
        if (activeId !== NEW_TAB_ID) {
          set({ newTab: null });
          return;
        }
        const back = tabs.find((t) => t.id === newTab.returnTo);
        const at = Math.min(newTab.index, tabs.length);
        const neighbor = back ?? tabs[at - 1] ?? tabs[at] ?? null;
        set({ newTab: null, activeId: neighbor?.id ?? null });
      },
    }),
    {
      name: TABS_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => localStorage),
      // Shape is validated in `merge`; any version's data is accepted as-is until then.
      migrate: (persisted) => persisted as TabsState,
      // The New Tab is never saved: while it is active, the tab before it is saved instead.
      partialize: ({ tabs, activeId, newTab }) => ({
        tabs: tabs.map(({ path, name }) => ({ path, name })),
        activeId: activeId === NEW_TAB_ID ? (newTab?.returnTo ?? null) : activeId,
      }),
      merge: (persisted, current) => {
        const saved = isRecord(persisted) ? persisted : {};
        const tabs = sanitizeTabs(saved.tabs);
        const activeId =
          typeof saved.activeId === "string" && tabs.some((t) => t.id === saved.activeId)
            ? saved.activeId
            : (tabs[0]?.id ?? null);
        return { ...current, tabs, activeId, newTab: null };
      },
    },
  ),
);
