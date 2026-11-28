import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { RepoSummary } from "../../ipc/bindings/RepoSummary";

export const RECENT_STORAGE_KEY = "ggit.recent.v1";
export const MAX_RECENT = 10;

export interface RecentRepo {
  path: string;
  name: string;
  openedAt: number;
}

interface RecentState {
  items: RecentRepo[];
  add(summary: RepoSummary): void;
  remove(path: string): void;
}

function sanitize(raw: unknown): RecentRepo[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RecentRepo[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const { path, name, openedAt } = e as Record<string, unknown>;
    if (typeof path !== "string" || path === "" || seen.has(path)) continue;
    if (typeof name !== "string" || typeof openedAt !== "number" || !Number.isFinite(openedAt))
      continue;
    seen.add(path);
    out.push({ path, name, openedAt });
  }
  return out.slice(0, MAX_RECENT);
}

export const useRecentRepos = create<RecentState>()(
  persist(
    (set) => ({
      items: [],
      add(summary) {
        const item: RecentRepo = { path: summary.path, name: summary.name, openedAt: Date.now() };
        set((s) => ({
          items: [item, ...s.items.filter((i) => i.path !== item.path)].slice(0, MAX_RECENT),
        }));
      },
      remove(path) {
        set((s) => ({ items: s.items.filter((i) => i.path !== path) }));
      },
    }),
    {
      name: RECENT_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => localStorage),
      migrate: (persisted) => persisted as RecentState,
      partialize: ({ items }) => ({ items }),
      merge: (persisted, current) => {
        const saved = typeof persisted === "object" && persisted !== null ? persisted : {};
        return { ...current, items: sanitize((saved as { items?: unknown }).items) };
      },
    },
  ),
);
