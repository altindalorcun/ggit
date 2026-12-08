import { CircleHelp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { DropdownMenu, MenuItem } from "../design/primitives";
import { usePalette } from "../features/palette/store";
import { useSettingsDialog } from "../features/settings/useSettingsDialog";
import { launchTutorial } from "../features/tutorial/launch";
import { showLogFile } from "./showLogFile";
import { SHORTCUTS } from "./shortcuts";

/** The Help menu for Linux and Windows (macOS has the native one): Tutorial, Settings, palette. */
export function HelpMenu() {
  const { t } = useTranslation();
  return (
    <DropdownMenu label={t("toolbar.help")} icon={CircleHelp}>
      <MenuItem onSelect={() => void launchTutorial()}>{t("appMenu.tutorial")}</MenuItem>
      <MenuItem onSelect={() => showLogFile(t)}>{t("appMenu.showLog")}</MenuItem>
      <MenuItem shortcut={SHORTCUTS.settings} onSelect={() => useSettingsDialog.getState().show()}>
        {t("appMenu.settings")}
      </MenuItem>
      <MenuItem shortcut={SHORTCUTS.commandPalette} onSelect={() => usePalette.getState().show()}>
        {t("actions.commandPalette.title")}
      </MenuItem>
    </DropdownMenu>
  );
}
