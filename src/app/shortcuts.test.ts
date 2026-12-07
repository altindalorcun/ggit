import { fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isMac } from "../design/platform";
import { useNativeMenu } from "./nativeMenuState";
import { matchesShortcut, SHORTCUTS, useGlobalShortcuts } from "./shortcuts";
import type { ShortcutHandlers } from "./shortcuts";

vi.mock("../design/platform", () => ({ isMac: vi.fn(() => false), isWindows: () => false }));

/** A binding in a canonical form: modifiers sorted, key lower-cased. */
function canonical(binding: string): string {
  const parts = binding.split("+");
  const key = (parts.pop() ?? "").toLowerCase();
  return [...parts.sort(), key].join("+");
}

const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

function editable(): HTMLElement {
  const div = document.createElement("div");
  div.setAttribute("contenteditable", "true");
  const inner = document.createElement("span");
  div.append(inner);
  document.body.append(div);
  return inner;
}

describe("SHORTCUTS", () => {
  it("binds each key combination once", () => {
    const keys = Object.values(SHORTCUTS).map(canonical);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("holds the app, Phase 3 and network bindings", () => {
    expect(SHORTCUTS).toEqual({
      commandPalette: "Mod+K",
      toggleCommandLog: "Mod+J",
      openRepository: "Mod+O",
      newTab: "Mod+T",
      newBranch: "Mod+Shift+N",
      stash: "Mod+Shift+S",
      popStash: "Mod+Shift+P",
      fetch: "Mod+Shift+F",
      pull: "Mod+Shift+L",
      push: "Mod+Shift+U",
      settings: "Mod+,",
    });
  });
});

describe("matchesShortcut", () => {
  it("reads Mod as Ctrl off macOS and Cmd on macOS", () => {
    expect(matchesShortcut(key({ key: "k", ctrlKey: true }), "Mod+K", false)).toBe(true);
    expect(matchesShortcut(key({ key: "k", metaKey: true }), "Mod+K", false)).toBe(false);
    expect(matchesShortcut(key({ key: "k", metaKey: true }), "Mod+K", true)).toBe(true);
    expect(matchesShortcut(key({ key: "k", ctrlKey: true }), "Mod+K", true)).toBe(false);
  });

  it("requires exactly the binding's modifiers", () => {
    const shifted = key({ key: "N", ctrlKey: true, shiftKey: true });
    expect(matchesShortcut(shifted, "Mod+Shift+N", false)).toBe(true);
    expect(matchesShortcut(shifted, "Mod+N", false)).toBe(false);
    expect(matchesShortcut(key({ key: "n", ctrlKey: true }), "Mod+Shift+N", false)).toBe(false);
    expect(matchesShortcut(key({ key: "k", ctrlKey: true, altKey: true }), "Mod+K", false)).toBe(
      false,
    );
    expect(matchesShortcut(key({ key: "k" }), "Mod+K", false)).toBe(false);
  });

  it("falls back to the physical key on a non-Latin layout only", () => {
    const cyrillic = key({ key: "л", code: "KeyK", ctrlKey: true });
    expect(matchesShortcut(cyrillic, "Mod+K", false)).toBe(true);
    // Dvorak: the key labelled "t" sits where QWERTY has K, and must not count as K.
    const dvorak = key({ key: "t", code: "KeyK", ctrlKey: true });
    expect(matchesShortcut(dvorak, "Mod+K", false)).toBe(false);
  });
});

describe("useGlobalShortcuts", () => {
  let handlers: Required<
    Pick<ShortcutHandlers, "commandPalette" | "toggleCommandLog" | "openRepository" | "settings">
  >;

  beforeEach(() => {
    vi.mocked(isMac).mockReturnValue(false);
    useNativeMenu.setState({ installed: false });
    handlers = {
      commandPalette: vi.fn(),
      toggleCommandLog: vi.fn(),
      openRepository: vi.fn(),
      settings: vi.fn(),
    };
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  function mount(h: ShortcutHandlers = handlers) {
    return renderHook(() => useGlobalShortcuts(h));
  }

  it("runs the bound handler and claims the key", () => {
    mount();
    const notCancelled = fireEvent.keyDown(document.body, { key: "j", ctrlKey: true });
    expect(handlers.toggleCommandLog).toHaveBeenCalledTimes(1);
    expect(notCancelled).toBe(false);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    expect(handlers.commandPalette).toHaveBeenCalledTimes(1);
  });

  it("leaves unbound and unhandled keys alone", () => {
    mount({ commandPalette: handlers.commandPalette });
    expect(fireEvent.keyDown(document.body, { key: "j", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: "x", ctrlKey: true })).toBe(true);
  });

  it("ignores shortcuts inside a text field, except the palette's", () => {
    mount();
    const textbox = document.createElement("div");
    textbox.setAttribute("role", "textbox");
    textbox.tabIndex = 0;
    const fields = [
      Object.assign(document.createElement("input"), { type: "text" }),
      document.createElement("textarea"),
      editable(),
      textbox,
      document.createElement("select"),
    ];
    for (const field of fields) {
      if (!field.isConnected) document.body.append(field);
      expect(fireEvent.keyDown(field, { key: "j", ctrlKey: true })).toBe(true);
      fireEvent.keyDown(field, { key: "k", ctrlKey: true });
    }
    expect(handlers.toggleCommandLog).not.toHaveBeenCalled();
    expect(handlers.commandPalette).toHaveBeenCalledTimes(fields.length);

    const checkbox = Object.assign(document.createElement("input"), { type: "checkbox" });
    document.body.append(checkbox);
    fireEvent.keyDown(checkbox, { key: "j", ctrlKey: true });
    expect(handlers.toggleCommandLog).toHaveBeenCalledTimes(1);
  });

  it("ignores every shortcut while a dialog is open, the palette's too", () => {
    mount();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-state", "open");
    document.body.append(dialog);

    expect(fireEvent.keyDown(document.body, { key: "j", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: "k", ctrlKey: true })).toBe(true);
    expect(handlers.toggleCommandLog).not.toHaveBeenCalled();
    expect(handlers.commandPalette).not.toHaveBeenCalled();

    dialog.setAttribute("role", "alertdialog");
    fireEvent.keyDown(document.body, { key: "j", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    expect(handlers.toggleCommandLog).not.toHaveBeenCalled();
    expect(handlers.commandPalette).not.toHaveBeenCalled();

    // A dialog animating out no longer counts.
    dialog.setAttribute("data-state", "closed");
    fireEvent.keyDown(document.body, { key: "j", ctrlKey: true });
    expect(handlers.toggleCommandLog).toHaveBeenCalledTimes(1);
  });

  it("reads Cmd as Mod on macOS", () => {
    vi.mocked(isMac).mockReturnValue(true);
    mount();
    fireEvent.keyDown(document.body, { key: "o", ctrlKey: true });
    expect(handlers.openRepository).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "o", metaKey: true });
    expect(handlers.openRepository).toHaveBeenCalledTimes(1);
  });

  it("keeps Cmd+K, Cmd+J and Cmd+, here on macOS when the native menu failed to install", () => {
    vi.mocked(isMac).mockReturnValue(true);
    useNativeMenu.setState({ installed: false });
    mount();
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    fireEvent.keyDown(document.body, { key: "j", metaKey: true });
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(handlers.commandPalette).toHaveBeenCalledTimes(1);
    expect(handlers.toggleCommandLog).toHaveBeenCalledTimes(1);
    expect(handlers.settings).toHaveBeenCalledTimes(1);
  });

  it("leaves Cmd+K, Cmd+J and Cmd+, to the native menu on macOS, so each fires once", () => {
    vi.mocked(isMac).mockReturnValue(true);
    useNativeMenu.setState({ installed: true });
    mount();
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    fireEvent.keyDown(document.body, { key: "j", metaKey: true });
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(handlers.commandPalette).not.toHaveBeenCalled();
    expect(handlers.toggleCommandLog).not.toHaveBeenCalled();
    expect(handlers.settings).not.toHaveBeenCalled();
  });

  it("ignores key repeat and IME composition", () => {
    mount();
    fireEvent.keyDown(document.body, { key: "j", ctrlKey: true, repeat: true });
    fireEvent.keyDown(document.body, { key: "j", ctrlKey: true, isComposing: true });
    fireEvent.keyDown(document.body, { key: "Process", keyCode: 229, ctrlKey: true });
    expect(handlers.toggleCommandLog).not.toHaveBeenCalled();
  });

  it("uses the latest handlers without re-subscribing", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(({ h }) => useGlobalShortcuts(h), {
      initialProps: { h: { toggleCommandLog: first } as ShortcutHandlers },
    });
    rerender({ h: { toggleCommandLog: second } });
    fireEvent.keyDown(document.body, { key: "j", ctrlKey: true });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("stops listening on unmount", () => {
    const { unmount } = mount();
    unmount();
    fireEvent.keyDown(document.body, { key: "j", ctrlKey: true });
    expect(handlers.toggleCommandLog).not.toHaveBeenCalled();
  });
});
