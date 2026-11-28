import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export const SIDEBAR_STORAGE_KEY = "ggit.sidebar.v1";

interface SidebarState {
  /** Collapsed sections by key (e.g. `tags`, `remote:origin`). Global, persisted. */
  collapsed: Record<string, boolean>;
  /** Ref filter text per Repository Tab id. Never persisted. */
  filterByTab: Record<string, string>;
  toggle(section: string): void;
  setFilter(tabId: string, text: string): void;
}

function sanitizeCollapsed(raw: unknown): Record<string, boolean> {
  if (typeof raw !== "object" || raw === null) return {};
  const out: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === true) out[key] = true;
  }
  return out;
}

export const useSidebar = create<SidebarState>()(
  persist(
    (set) => ({
      collapsed: {},
      filterByTab: {},
      toggle(section) {
        set((s) => {
          const collapsed = { ...s.collapsed };
          if (collapsed[section]) delete collapsed[section];
          else collapsed[section] = true;
          return { collapsed };
        });
      },
      setFilter(tabId, text) {
        set((s) => ({ filterByTab: { ...s.filterByTab, [tabId]: text } }));
      },
    }),
    {
      name: SIDEBAR_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => localStorage),
      migrate: (persisted) => persisted as SidebarState,
      partialize: ({ collapsed }) => ({ collapsed }),
      merge: (persisted, current) => {
        const saved =
          typeof persisted === "object" && persisted !== null
            ? (persisted as Record<string, unknown>)
            : {};
        return { ...current, collapsed: sanitizeCollapsed(saved.collapsed) };
      },
    },
  ),
);
