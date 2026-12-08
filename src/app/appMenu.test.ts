import i18next from "i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isMac } from "../design/platform";
import { initI18n } from "../i18n";
import { useCommandLog } from "../features/command-log/store";
import { usePalette } from "../features/palette/store";
import { useSettingsDialog } from "../features/settings/useSettingsDialog";
import { launchTutorial } from "../features/tutorial/launch";
import { revealLogFile } from "../ipc/commands";
import { installAppMenu } from "./appMenu";
import { useNativeMenu } from "./nativeMenuState";

vi.mock("../design/platform", () => ({ isMac: vi.fn(() => true), isWindows: () => false }));
vi.mock("../features/tutorial/launch", () => ({ launchTutorial: vi.fn() }));
vi.mock("../ipc/commands", () => ({ revealLogFile: vi.fn(async () => {}) }));

interface Item {
  kind: "item" | "predefined" | "submenu";
  opts: {
    text?: string;
    item?: unknown;
    accelerator?: string;
    items?: Item[];
    action?: () => void;
  };
  setAsWindowsMenuForNSApp: ReturnType<typeof vi.fn>;
  setAsHelpMenuForNSApp: ReturnType<typeof vi.fn>;
}

const menu = vi.hoisted(() => ({
  created: [] as unknown[],
  setAsAppMenu: vi.fn(async () => null),
  menuNew: vi.fn(),
  failNext: false,
}));

vi.mock("@tauri-apps/api/menu", () => {
  const make = (kind: string) => ({
    new: vi.fn(async (opts: unknown) => {
      if (menu.failNext) throw new Error("menu api down");
      const item = {
        kind,
        opts,
        setAsWindowsMenuForNSApp: vi.fn(async () => {}),
        setAsHelpMenuForNSApp: vi.fn(async () => {}),
      };
      menu.created.push(item);
      return item;
    }),
  });
  return {
    Menu: {
      new: vi.fn(async (opts: unknown) => {
        menu.menuNew(opts);
        return { opts, setAsAppMenu: menu.setAsAppMenu };
      }),
    },
    Submenu: make("submenu"),
    MenuItem: make("item"),
    PredefinedMenuItem: make("predefined"),
  };
});

const submenus = () => (menu.created as Item[]).filter((i) => i.kind === "submenu");
const titles = () => submenus().map((s) => (s.opts as { text: string }).text);
const sub = (title: string) => submenus().find((s) => (s.opts as { text: string }).text === title)!;
const find = (s: Item, text: string) =>
  (s.opts.items as Item[]).find((i) => (i.opts as { text?: string }).text === text)!;

describe("installAppMenu", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(async () => {
    vi.mocked(isMac).mockReturnValue(true);
    menu.created.length = 0;
    menu.menuNew.mockClear();
    menu.setAsAppMenu.mockClear();
    menu.failNext = false;
    document.body.innerHTML = "";
    useNativeMenu.setState({ installed: false });
    vi.mocked(launchTutorial).mockClear();
    useSettingsDialog.setState({ open: false });
    usePalette.setState({ step: null });
    await i18next.changeLanguage("en");
  });

  it("builds the ggit, Edit, View, Window and Help submenus and sets them as the app menu", async () => {
    await installAppMenu(i18next.t);
    expect(titles()).toEqual(["ggit", "Edit", "View", "Window", "Help"]);
    expect(menu.setAsAppMenu).toHaveBeenCalledTimes(1);
    expect(sub("Window").setAsWindowsMenuForNSApp).toHaveBeenCalled();
    expect(sub("Help").setAsHelpMenuForNSApp).toHaveBeenCalled();
  });

  it("puts the predefined editing items in Edit", async () => {
    await installAppMenu(i18next.t);
    const items = (sub("Edit").opts.items as Item[]).map((i) => i.opts.item);
    expect(items).toEqual(
      expect.arrayContaining(["Undo", "Redo", "Cut", "Copy", "Paste", "SelectAll"]),
    );
  });

  it("binds accelerators and runs the stores' actions", async () => {
    await installAppMenu(i18next.t);
    const settings = find(sub("ggit"), "Settings…");
    expect(settings.opts.accelerator).toBe("CmdOrCtrl+,");
    settings.opts.action?.();
    expect(useSettingsDialog.getState().open).toBe(true);

    const palette = find(sub("View"), "Command Palette…");
    expect(palette.opts.accelerator).toBe("CmdOrCtrl+K");
    palette.opts.action?.();
    expect(usePalette.getState().step).not.toBeNull();

    const log = find(sub("View"), "Command Log");
    expect(log.opts.accelerator).toBe("CmdOrCtrl+J");
    const before = useCommandLog.getState().open;
    log.opts.action?.();
    expect(useCommandLog.getState().open).toBe(!before);

    find(sub("Help"), "ggit Tutorial").opts.action?.();
    expect(launchTutorial).toHaveBeenCalledTimes(1);

    find(sub("Help"), "Show Log File").opts.action?.();
    expect(revealLogFile).toHaveBeenCalledTimes(1);
  });

  it("titles the submenus in Turkish after a language change", async () => {
    await i18next.changeLanguage("tr");
    await installAppMenu(i18next.t);
    expect(titles()).toEqual(["ggit", "Düzen", "Görünüm", "Pencere", "Yardım"]);
  });

  it("marks the native menu installed only after it was set", async () => {
    await installAppMenu(i18next.t);
    expect(useNativeMenu.getState().installed).toBe(true);
  });

  it("does nothing from Settings, Command Palette and Command Log while a dialog is open", async () => {
    await installAppMenu(i18next.t);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-state", "open");
    document.body.append(dialog);
    find(sub("ggit"), "Settings…").opts.action?.();
    find(sub("View"), "Command Palette…").opts.action?.();
    const before = useCommandLog.getState().open;
    find(sub("View"), "Command Log").opts.action?.();
    expect(useSettingsDialog.getState().open).toBe(false);
    expect(usePalette.getState().step).toBeNull();
    expect(useCommandLog.getState().open).toBe(before);
  });

  it("runs Settings, Command Log and the palette while a text field has focus", async () => {
    await installAppMenu(i18next.t);
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    find(sub("ggit"), "Settings…").opts.action?.();
    const before = useCommandLog.getState().open;
    find(sub("View"), "Command Log").opts.action?.();
    expect(useSettingsDialog.getState().open).toBe(true);
    expect(useCommandLog.getState().open).toBe(!before);
    find(sub("View"), "Command Palette…").opts.action?.();
    expect(usePalette.getState().step).not.toBeNull();
  });

  it("keeps Close Window in the Window menu", async () => {
    await installAppMenu(i18next.t);
    const items = (sub("Window").opts.items as Item[]).map((i) => i.opts.item);
    expect(items).toContain("CloseWindow");
  });

  it("does not let an older install land after a newer one", async () => {
    const first = installAppMenu(i18next.t);
    await i18next.changeLanguage("tr");
    await installAppMenu(i18next.t);
    await first;
    expect(menu.setAsAppMenu).toHaveBeenCalledTimes(1);
    expect((menu.menuNew.mock.calls[0][0] as { items: Item[] }).items[1].opts.text).toBe("Düzen");
  });

  it("does nothing off macOS", async () => {
    vi.mocked(isMac).mockReturnValue(false);
    await installAppMenu(i18next.t);
    expect(menu.menuNew).not.toHaveBeenCalled();
    expect(menu.created).toHaveLength(0);
  });

  it("logs a failing menu API once and does not throw", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    menu.failNext = true;
    await expect(installAppMenu(i18next.t)).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    expect(useNativeMenu.getState().installed).toBe(false);
    error.mockRestore();
  });
});
