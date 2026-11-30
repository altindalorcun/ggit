import { create } from "zustand";
import type { CommandLogEntry } from "../../ipc/bindings/CommandLogEntry";

/** Older entries are dropped beyond this many, oldest first. */
export const COMMAND_LOG_CAP = 1000;

interface CommandLogState {
  /** Oldest first; the newest entry is last. */
  entries: CommandLogEntry[];
  open: boolean;
  /** Show every repository's entries (and app-level ones). In memory only. */
  showAll: boolean;
  append(entry: CommandLogEntry): void;
  /** Merges entries (e.g. the backend backlog): dedupes by id, keeps id order, applies the cap. */
  merge(entries: CommandLogEntry[]): void;
  clear(): void;
  toggle(): void;
  toggleShowAll(): void;
}

export const useCommandLog = create<CommandLogState>()((set) => ({
  entries: [],
  open: false,
  showAll: false,

  append(entry) {
    set((s) => {
      if (s.entries.some((e) => e.id === entry.id)) return s;
      const entries = [...s.entries, entry];
      return {
        entries: entries.length > COMMAND_LOG_CAP ? entries.slice(-COMMAND_LOG_CAP) : entries,
      };
    });
  },

  merge(incoming) {
    set((s) => {
      const byId = new Map(s.entries.map((e) => [e.id, e]));
      for (const e of incoming) if (!byId.has(e.id)) byId.set(e.id, e);
      const entries = [...byId.values()].sort((a, b) => a.id - b.id);
      return {
        entries: entries.length > COMMAND_LOG_CAP ? entries.slice(-COMMAND_LOG_CAP) : entries,
      };
    });
  },

  clear() {
    set({ entries: [] });
  },

  toggle() {
    set((s) => ({ open: !s.open }));
  },

  toggleShowAll() {
    set((s) => ({ showAll: !s.showAll }));
  },
}));
