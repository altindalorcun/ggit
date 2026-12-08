import { renderHook } from "@testing-library/react";
import { fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { RepoAction } from "../actions/registry";

vi.mock("../../design/platform", () => ({ isMac: () => true, isWindows: () => false }));

import { useNativeMenu } from "../../app/nativeMenuState";
import { usePaletteShortcut } from "./usePaletteShortcut";

const settings = {
  shortcut: "Mod+,",
  disabled: false,
  perform: vi.fn(),
  title: "Settings",
} as unknown as RepoAction;

describe("usePaletteShortcut on macOS", () => {
  it("runs Settings on Cmd+, when the native menu is not installed", () => {
    useNativeMenu.setState({ installed: false });
    renderHook(() => usePaletteShortcut([settings]));
    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(settings.perform).toHaveBeenCalled();
  });
});
