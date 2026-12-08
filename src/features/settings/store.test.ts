import { beforeEach, describe, expect, it } from "vitest";
import { GUI_MERGETOOLS, MAX_EDITOR_COMMAND, SETTINGS_STORAGE_KEY, useSettings } from "./store";

const DEFAULTS_FOR_TEST = {
  language: "system",
  theme: "system",
  showCommandPreview: true,
  editorCommand: "",
  mergetool: "gitConfig",
  cloneDirectory: null,
} as const;

async function rehydrateWith(state: unknown) {
  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ state, version: 1 }));
  await useSettings.persist.rehydrate();
  return useSettings.getState();
}

describe("settings store", () => {
  beforeEach(() => {
    localStorage.clear();
    useSettings.setState({ ...DEFAULTS_FOR_TEST });
  });

  it("shows the Command Preview by default", () => {
    expect(SETTINGS_STORAGE_KEY).toBe("ggit.settings.v1");
    expect(useSettings.getState().showCommandPreview).toBe(true);
  });

  it("persists the Command Preview setting", () => {
    useSettings.getState().setShowCommandPreview(false);
    const saved = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) ?? "null");
    expect(saved.state).toEqual({ ...DEFAULTS_FOR_TEST, showCommandPreview: false });
  });

  it("rehydrates a saved setting", async () => {
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ state: { showCommandPreview: false }, version: 1 }),
    );
    await useSettings.persist.rehydrate();
    expect(useSettings.getState().showCommandPreview).toBe(false);
  });

  it("survives corrupt or malformed persisted data", async () => {
    localStorage.setItem(SETTINGS_STORAGE_KEY, "{oops");
    await useSettings.persist.rehydrate();
    expect(useSettings.getState().showCommandPreview).toBe(true);

    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ state: { showCommandPreview: "nope" }, version: 1 }),
    );
    await useSettings.persist.rehydrate();
    expect(useSettings.getState().showCommandPreview).toBe(true);

    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ state: null, version: 1 }));
    await useSettings.persist.rehydrate();
    expect(useSettings.getState().showCommandPreview).toBe(true);
  });

  it("falls back to the default for each malformed field", async () => {
    expect((await rehydrateWith({ language: "de" })).language).toBe("system");
    expect((await rehydrateWith({ theme: 3 })).theme).toBe("system");
    expect((await rehydrateWith({ mergetool: "vimdiff" })).mergetool).toBe("gitConfig");
    expect((await rehydrateWith({ cloneDirectory: "relative/x" })).cloneDirectory).toBeNull();
    expect((await rehydrateWith({ editorCommand: 7 })).editorCommand).toBe("");
  });

  it("accepts a known mergetool and rejects a terminal one", async () => {
    expect((await rehydrateWith({ mergetool: "meld" })).mergetool).toBe("meld");
    useSettings.getState().setMergetool("vscode");
    expect(useSettings.getState().mergetool).toBe("vscode");
    // @ts-expect-error not a GuiMergetool
    useSettings.getState().setMergetool("vimdiff");
    expect(useSettings.getState().mergetool).toBe("gitConfig");
  });

  it("keeps the mergetool list in step with the backend's GuiMergetool type", () => {
    expect(GUI_MERGETOOLS).toHaveLength(18);
    expect(new Set(GUI_MERGETOOLS).size).toBe(18);
    expect(GUI_MERGETOOLS).not.toContain("vimdiff");
  });

  it("keeps valid values", async () => {
    const s = await rehydrateWith({
      language: "tr",
      theme: "dark",
      editorCommand: "code --wait",
      cloneDirectory: "/Users/a/code",
    });
    expect(s.language).toBe("tr");
    expect(s.theme).toBe("dark");
    expect(s.editorCommand).toBe("code --wait");
    expect(s.cloneDirectory).toBe("/Users/a/code");
    expect((await rehydrateWith({ cloneDirectory: "C:\\work" })).cloneDirectory).toBe("C:\\work");
  });

  it("reads the old v1 shape and fills the rest from the defaults", async () => {
    const s = await rehydrateWith({ showCommandPreview: false });
    expect(s).toMatchObject({ ...DEFAULTS_FOR_TEST, showCommandPreview: false });
  });

  it("refuses an editor command longer than the reload limit", () => {
    const s = useSettings.getState();
    s.setEditorCommand("code");
    s.setEditorCommand("x".repeat(MAX_EDITOR_COMMAND + 1));
    expect(useSettings.getState().editorCommand).toBe("code");
    s.setEditorCommand("x".repeat(MAX_EDITOR_COMMAND));
    expect(useSettings.getState().editorCommand).toHaveLength(MAX_EDITOR_COMMAND);
  });

  it("has a setter for every field", () => {
    const s = useSettings.getState();
    s.setLanguage("tr");
    s.setTheme("light");
    s.setEditorCommand("code");
    s.setMergetool("gitConfig");
    s.setCloneDirectory("/x");
    expect(useSettings.getState()).toMatchObject({
      language: "tr",
      theme: "light",
      editorCommand: "code",
      mergetool: "gitConfig",
      cloneDirectory: "/x",
    });
  });
});
