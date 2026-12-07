import { Menu, MenuItem, PredefinedMenuItem, Submenu } from "@tauri-apps/api/menu";
import type { TFunction } from "i18next";
import { isMac } from "../design/platform";
import { useCommandLog } from "../features/command-log/store";
import { usePalette } from "../features/palette/store";
import { useSettingsDialog } from "../features/settings/useSettingsDialog";
import { launchTutorial } from "../features/tutorial/launch";

type PredefinedItem =
  | "Services"
  | "Undo"
  | "Redo"
  | "Cut"
  | "Copy"
  | "Paste"
  | "SelectAll"
  | "Minimize"
  | "Maximize"
  | "Fullscreen";

/** Reported at most once: a menu API that rejects will reject on every rebuild. */
let reported = false;

/**
 * Builds the macOS menu bar and makes it the app menu; a no-op elsewhere (Linux and Windows
 * get the in-app Help button). Items act through the stores' `getState()`, outside React.
 * Never throws: if the menu API fails, the app still renders (the failure is logged once).
 * Call again when the language changes.
 */
export async function installAppMenu(t: TFunction): Promise<void> {
  if (!isMac()) return;
  try {
    const sep = () => PredefinedMenuItem.new({ item: "Separator" });
    const predefined = (item: PredefinedItem) => PredefinedMenuItem.new({ item });

    const app = await Submenu.new({
      text: "ggit",
      items: [
        await PredefinedMenuItem.new({ item: { About: null }, text: t("appMenu.about") }),
        await sep(),
        await MenuItem.new({
          id: "settings",
          text: t("appMenu.settings"),
          accelerator: "CmdOrCtrl+,",
          action: () => useSettingsDialog.getState().show(),
        }),
        await sep(),
        await predefined("Services"),
        await sep(),
        await PredefinedMenuItem.new({ item: "Hide", text: t("appMenu.hide") }),
        await PredefinedMenuItem.new({ item: "HideOthers", text: t("appMenu.hideOthers") }),
        await PredefinedMenuItem.new({ item: "ShowAll", text: t("appMenu.showAll") }),
        await sep(),
        await PredefinedMenuItem.new({ item: "Quit", text: t("appMenu.quit") }),
      ],
    });

    const edit = await Submenu.new({
      text: t("appMenu.edit"),
      items: [
        await predefined("Undo"),
        await predefined("Redo"),
        await sep(),
        await predefined("Cut"),
        await predefined("Copy"),
        await predefined("Paste"),
        await predefined("SelectAll"),
      ],
    });

    const view = await Submenu.new({
      text: t("appMenu.view"),
      items: [
        await MenuItem.new({
          id: "commandPalette",
          text: t("appMenu.commandPalette"),
          accelerator: "CmdOrCtrl+K",
          action: () => {
            // As the shortcut did: a palette that is open stays as it is.
            const { step, show } = usePalette.getState();
            if (step === null) show();
          },
        }),
        await MenuItem.new({
          id: "commandLog",
          text: t("appMenu.commandLog"),
          accelerator: "CmdOrCtrl+J",
          action: () => useCommandLog.getState().toggle(),
        }),
      ],
    });

    const window = await Submenu.new({
      text: t("appMenu.window"),
      items: [
        await predefined("Minimize"),
        await predefined("Maximize"),
        await sep(),
        await predefined("Fullscreen"),
      ],
    });

    const help = await Submenu.new({
      text: t("appMenu.help"),
      items: [
        await MenuItem.new({
          id: "tutorial",
          text: t("appMenu.tutorial"),
          action: () => void launchTutorial(),
        }),
      ],
    });

    const menu = await Menu.new({ items: [app, edit, view, window, help] });
    await menu.setAsAppMenu();
    await window.setAsWindowsMenuForNSApp();
    await help.setAsHelpMenuForNSApp();
  } catch (error) {
    if (!reported) {
      reported = true;
      console.error("ggit: could not install the app menu", error);
    }
  }
}
