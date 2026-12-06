import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTabs } from "../../app/store/tabs";
import { COMPOSER_FOCUS_TTL_MS, useComposerFocus } from "./composerFocus";

describe("composer focus requests", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useTabs.setState({ activeId: "tab:a" });
    useComposerFocus.setState({ request: null });
  });
  afterEach(() => {
    vi.useRealTimers();
    useTabs.setState({ activeId: null });
  });

  it("waits for its composer a short while, then lapses", () => {
    useComposerFocus.getState().requestFocus("tab:a");
    vi.advanceTimersByTime(COMPOSER_FOCUS_TTL_MS - 1);
    expect(useComposerFocus.getState().request).toBe("tab:a");
    vi.advanceTimersByTime(1);
    expect(useComposerFocus.getState().request).toBeNull();
  });

  it("an older request's lapse leaves a newer one alone", () => {
    useComposerFocus.getState().requestFocus("tab:a");
    vi.advanceTimersByTime(COMPOSER_FOCUS_TTL_MS / 2);
    useComposerFocus.getState().requestFocus("tab:a");
    vi.advanceTimersByTime(COMPOSER_FOCUS_TTL_MS / 2);
    expect(useComposerFocus.getState().request).toBe("tab:a");
  });

  it("lapses once another tab is active", () => {
    useComposerFocus.getState().requestFocus("tab:a");
    useTabs.setState({ activeId: "tab:b" });
    expect(useComposerFocus.getState().request).toBeNull();
  });
});
