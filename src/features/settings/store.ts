import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export const SETTINGS_STORAGE_KEY = "ggit.settings.v1";

interface Settings {
  /** Show the exact git command lines before every write (default on). */
  showCommandPreview: boolean;
}

interface SettingsState extends Settings {
  setShowCommandPreview(show: boolean): void;
}

const DEFAULTS: Settings = { showCommandPreview: true };

/** App preferences, persisted. Unknown or malformed saved values fall back to the defaults. */
export const useSettings = create<SettingsState>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      setShowCommandPreview(show) {
        set({ showCommandPreview: show });
      },
    }),
    {
      name: SETTINGS_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => localStorage),
      // Shape is validated in `merge`; any version's data is accepted as-is until then.
      migrate: (persisted) => persisted as SettingsState,
      partialize: ({ showCommandPreview }) => ({ showCommandPreview }),
      merge: (persisted, current) => {
        const saved =
          typeof persisted === "object" && persisted !== null
            ? (persisted as Record<string, unknown>)
            : {};
        return {
          ...current,
          showCommandPreview:
            typeof saved.showCommandPreview === "boolean"
              ? saved.showCommandPreview
              : DEFAULTS.showCommandPreview,
        };
      },
    },
  ),
);
