import { create } from "zustand";

/** One open repository within the window (GLOSSARY: Repository Tab). */
export interface RepoTab {
  id: string;
  path: string;
  /** Last path segment, shown on the tab. */
  name: string;
}

interface TabsState {
  tabs: RepoTab[];
  activeId: string | null;
  /** Opens `path` (or activates it if already open) and returns its tab id. */
  openTab(path: string): string;
  closeTab(id: string): void;
  activate(id: string): void;
}

function lastSegment(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Stable, path-derived id: restoring persisted tabs can never collide with new ones. */
function tabIdFor(path: string): string {
  return `tab:${path}`;
}

export const useTabs = create<TabsState>()((set, get) => ({
  tabs: [],
  activeId: null,

  openTab(path) {
    const existing = get().tabs.find((t) => t.path === path);
    if (existing) {
      set({ activeId: existing.id });
      return existing.id;
    }
    const tab: RepoTab = { id: tabIdFor(path), path, name: lastSegment(path) };
    set((s) => ({ tabs: [...s.tabs, tab], activeId: tab.id }));
    return tab.id;
  },

  closeTab(id) {
    set((s) => {
      const index = s.tabs.findIndex((t) => t.id === id);
      if (index === -1) return s;
      const tabs = s.tabs.filter((t) => t.id !== id);
      if (s.activeId !== id) return { tabs };
      // Prefer the tab that slides into the closed one's place, else its left neighbor.
      const neighbor = tabs[index] ?? tabs[index - 1] ?? null;
      return { tabs, activeId: neighbor?.id ?? null };
    });
  },

  activate(id) {
    if (get().tabs.some((t) => t.id === id)) set({ activeId: id });
  },
}));
