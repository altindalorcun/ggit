import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { Language } from "../../i18n";
import type { GuiMergetool } from "../../ipc/bindings/GuiMergetool";

export const SETTINGS_STORAGE_KEY = "ggit.settings.v1";

export type LanguageSetting = "system" | Language;
export type ThemeSetting = "system" | "light" | "dark";

/**
 * The external merge tools ggit can start by name: the backend's `GUI_MERGETOOLS`, in the
 * same order. `satisfies` and the `Missing` check fail to compile when the two drift.
 */
export const GUI_MERGETOOLS = [
  "araxis",
  "bc",
  "bc3",
  "bc4",
  "deltawalker",
  "diffmerge",
  "diffuse",
  "ecmerge",
  "guiffy",
  "gvimdiff",
  "kdiff3",
  "meld",
  "opendiff",
  "p4merge",
  "smerge",
  "tkdiff",
  "vscode",
  "xxdiff",
] as const satisfies readonly GuiMergetool[];
type Missing = Exclude<GuiMergetool, (typeof GUI_MERGETOOLS)[number]>;
const _allToolsListed: [Missing] extends [never] ? true : never = true;
void _allToolsListed;
export type MergetoolSetting = "gitConfig" | GuiMergetool;
export type { GuiMergetool };

const LANGUAGES: readonly LanguageSetting[] = ["system", "en", "tr"];
const THEMES: readonly ThemeSetting[] = ["system", "light", "dark"];
export const MAX_EDITOR_COMMAND = 4096;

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
      setEditorCommand: (command) =>
        // Longer input is refused (kept as it was): `merge` would drop it on reload anyway.
        set((s) => ({
          editorCommand: command.length <= MAX_EDITOR_COMMAND ? command : s.editorCommand,
        })),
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
