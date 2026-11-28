import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { HeadState } from "../../ipc/bindings/HeadState";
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
  /** Last path segment, shown on the tab. */
  name: string;
  /** HEAD as of opening; absent until the repository is open (never persisted). */
  head?: HeadState;
}

interface TabsState {
  tabs: RepoTab[];
  activeId: string | null;
  /** True while persisted tabs are being re-opened at startup. Never persisted. */
  restoring: boolean;
  /** Opens the repository (or activates it if already open) and returns its tab id. */
  openTab(summary: RepoSummary): string;
  closeTab(id: string): void;
  activate(id: string): void;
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

      openTab(summary) {
        const id = tabIdFor(summary.path);
        const existing = get().tabs.find((t) => t.id === id);
        if (existing) {
          set((s) => ({
            activeId: existing.id,
            tabs: s.tabs.map((t) =>
              t.id === existing.id ? { ...t, repoId: summary.id, head: summary.head } : t,
            ),
          }));
          return existing.id;
        }
        const tab: RepoTab = {
          id,
          repoId: summary.id,
          path: summary.path,
          name: summary.name || lastSegment(summary.path),
          head: summary.head,
        };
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
    }),
    {
      name: TABS_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => localStorage),
      // Shape is validated in `merge`; any version's data is accepted as-is until then.
      migrate: (persisted) => persisted as TabsState,
      partialize: ({ tabs, activeId }) => ({
        tabs: tabs.map(({ path, name }) => ({ path, name })),
        activeId,
      }),
      merge: (persisted, current) => {
        const saved = isRecord(persisted) ? persisted : {};
        const tabs = sanitizeTabs(saved.tabs);
        const activeId =
          typeof saved.activeId === "string" && tabs.some((t) => t.id === saved.activeId)
            ? saved.activeId
            : (tabs[0]?.id ?? null);
        return { ...current, tabs, activeId };
      },
    },
  ),
);
