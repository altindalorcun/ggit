import { SquareTerminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "../design/primitives";
import { isMac } from "../design/platform";
import { useCommandLog } from "../features/command-log/store";
import { TabBar } from "./TabBar";
import styles from "./Toolbar.module.css";

export const COMMAND_LOG_REGION_ID = "command-log-region";

export interface ToolbarProps {
  /** Content is scrolled under the toolbar: show the scroll-edge hairline. */
  scrolled?: boolean;
}

/**
 * Translucent title/toolbar row floating over the content. On macOS it hosts the
 * inset traffic lights (Overlay title bar), so it keeps their area clear; its empty
 * space drags the window.
 */
export function Toolbar({ scrolled = false }: ToolbarProps) {
  const { t } = useTranslation();
  const open = useCommandLog((s) => s.open);
  const toggle = useCommandLog((s) => s.toggle);

  return (
    <header
      data-testid="toolbar"
      aria-label={t("toolbar.label")}
      className={styles.toolbar}
      data-platform={isMac() ? "mac" : undefined}
      data-scrolled={scrolled || undefined}
      data-tauri-drag-region
    >
      <TabBar />
      <div className={styles.spacer} data-tauri-drag-region />
      <IconButton
        icon={SquareTerminal}
        label={t("toolbar.commandLog")}
        shortcut="Mod+J"
        aria-pressed={open}
        aria-controls={open ? COMMAND_LOG_REGION_ID : undefined}
        className={styles.toggle}
        onClick={toggle}
      />
    </header>
  );
}
