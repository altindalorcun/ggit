import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { Language } from "../../i18n";

export const SETTINGS_STORAGE_KEY = "ggit.settings.v1";

export type LanguageSetting = "system" | Language;
export type ThemeSetting = "system" | "light" | "dark";

/** The external merge tools ggit can start by name. Task 6.4 fills this from the backend's list. */
export const GUI_MERGETOOLS = [] as const;
export type GuiMergetool = (typeof GUI_MERGETOOLS)[number];
export type MergetoolSetting = "gitConfig" | GuiMergetool;

const LANGUAGES: readonly LanguageSetting[] = ["system", "en", "tr"];
const THEMES: readonly ThemeSetting[] = ["system", "light", "dark"];
const MAX_EDITOR_COMMAND = 4096;

interface Settings {
  language: LanguageSetting;
  theme: ThemeSetting;
  /** Show the exact git command lines before every write (default on). */
  showCommandPreview: boolean;
  /** "" = the system default app for the file type. */
  editorCommand: string;
  mergetool: MergetoolSetting;
  /** Absolute folder the Clone dialog starts in; null = none chosen. */
  cloneDirectory: string | null;
}

interface SettingsState extends Settings {
  setLanguage(language: LanguageSetting): void;
  setTheme(theme: ThemeSetting): void;
  setShowCommandPreview(show: boolean): void;
  setEditorCommand(command: string): void;
  setMergetool(tool: MergetoolSetting): void;
  setCloneDirectory(path: string | null): void;
}

const DEFAULTS: Settings = {
  language: "system",
  theme: "system",
  showCommandPreview: true,
  editorCommand: "",
  mergetool: "gitConfig",
  cloneDirectory: null,
};

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find((a) => a === value) ?? fallback;
}

/** App preferences, persisted. Unknown or malformed saved values fall back to the defaults. */
export const useSettings = create<SettingsState>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      setLanguage: (language) => set({ language: pick(language, LANGUAGES, "system") }),
      setTheme: (theme) => set({ theme: pick(theme, THEMES, "system") }),
      setShowCommandPreview: (show) => set({ showCommandPreview: show }),
      setEditorCommand: (command) => set({ editorCommand: command }),
      setMergetool: (tool) =>
        set({
          mergetool: pick<MergetoolSetting>(tool, ["gitConfig", ...GUI_MERGETOOLS], "gitConfig"),
        }),
      setCloneDirectory: (path) =>
        set({ cloneDirectory: path !== null && isAbsolutePath(path) ? path : null }),
    }),
    {
      name: SETTINGS_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => localStorage),
      // Shape is validated in `merge`; any version's data is accepted as-is until then.
      migrate: (persisted) => persisted as SettingsState,
      partialize: (s): Settings => ({
        language: s.language,
        theme: s.theme,
        showCommandPreview: s.showCommandPreview,
        editorCommand: s.editorCommand,
        mergetool: s.mergetool,
        cloneDirectory: s.cloneDirectory,
      }),
      merge: (persisted, current) => {
        const saved =
          typeof persisted === "object" && persisted !== null
            ? (persisted as Record<string, unknown>)
            : {};
        return {
          ...current,
          language: pick(saved.language, LANGUAGES, DEFAULTS.language),
          theme: pick(saved.theme, THEMES, DEFAULTS.theme),
          showCommandPreview:
            typeof saved.showCommandPreview === "boolean"
              ? saved.showCommandPreview
              : DEFAULTS.showCommandPreview,
          editorCommand:
            typeof saved.editorCommand === "string" &&
            saved.editorCommand.length <= MAX_EDITOR_COMMAND
              ? saved.editorCommand
              : DEFAULTS.editorCommand,
          mergetool: pick<MergetoolSetting>(
            saved.mergetool,
            ["gitConfig", ...GUI_MERGETOOLS],
            DEFAULTS.mergetool,
          ),
          cloneDirectory:
            typeof saved.cloneDirectory === "string" && isAbsolutePath(saved.cloneDirectory)
              ? saved.cloneDirectory
              : DEFAULTS.cloneDirectory,
        };
      },
    },
  ),
);
