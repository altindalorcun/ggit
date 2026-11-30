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
      const entries = [...s.entries, entry];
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
