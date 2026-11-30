import { beforeEach, describe, expect, it } from "vitest";
import { SETTINGS_STORAGE_KEY, useSettings } from "./store";

describe("settings store", () => {
  beforeEach(() => {
    localStorage.clear();
    useSettings.setState({ showCommandPreview: true });
  });

  it("shows the Command Preview by default", () => {
    expect(SETTINGS_STORAGE_KEY).toBe("ggit.settings.v1");
    expect(useSettings.getState().showCommandPreview).toBe(true);
  });

  it("persists the Command Preview setting", () => {
    useSettings.getState().setShowCommandPreview(false);
    const saved = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) ?? "null");
    expect(saved.state).toEqual({ showCommandPreview: false });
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
});
