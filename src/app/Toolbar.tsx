import { ArchiveRestore, Archive, GitBranchPlus, SquareTerminal } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton, Tooltip } from "../design/primitives";
import { isMac } from "../design/platform";
import type { ActionId, RepoAction } from "../features/actions/registry";
import { useRepoActions } from "../features/actions/useRepoActions";
import { useCommandLog } from "../features/command-log/store";
import { SHORTCUTS } from "./shortcuts";
import { useTabs } from "./store/tabs";
import type { RepoTab } from "./store/tabs";
import { TabBar } from "./TabBar";
import styles from "./Toolbar.module.css";

export const COMMAND_LOG_REGION_ID = "command-log-region";

export interface ToolbarProps {
  /** Content is scrolled under the toolbar: show the scroll-edge hairline. */
  scrolled?: boolean;
}

/** The toolbar's Actions, in order, with their compact label key and icon. */
const TOOLBAR_ACTIONS: { id: ActionId; label: string; icon: LucideIcon }[] = [
  { id: "newBranch", label: "toolbar.branch", icon: GitBranchPlus },
  { id: "stash", label: "toolbar.stash", icon: Archive },
  { id: "popStash", label: "toolbar.pop", icon: ArchiveRestore },
];

/**
 * One toolbar Action: icon over a short label, its tooltip giving the explanation, git
 * command and shortcut. A disabled Action stays focusable (`aria-disabled`) so its tooltip
 * can say why.
 */
function ToolbarAction({
  action,
  label,
  icon: Icon,
}: {
  action: RepoAction;
  label: string;
  icon: LucideIcon;
}) {
  return (
    <Tooltip
      content={
        <>
          {action.description}
          {action.disabledReason && <span className={styles.reason}>{action.disabledReason}</span>}
        </>
      }
      command={action.command}
      shortcut={action.shortcut}
    >
      <button
        type="button"
        className={styles.action}
        aria-disabled={action.disabled || undefined}
        onClick={() => action.perform()}
      >
        <Icon aria-hidden="true" size={16} strokeWidth={1.75} />
        <span className={styles.actionLabel}>{label}</span>
      </button>
    </Tooltip>
  );
}

function RepoToolbarActions({ tab }: { tab: RepoTab }) {
  const { t } = useTranslation();
  const actions = useRepoActions(tab);
  return (
    <div role="group" aria-label={t("toolbar.actions")} className={styles.actions}>
      {TOOLBAR_ACTIONS.map(({ id, label, icon }) => {
        const action = actions.find((a) => a.id === id);
        return action && <ToolbarAction key={id} action={action} label={t(label)} icon={icon} />;
      })}
    </div>
  );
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
  const activeTab = useTabs((s) => s.tabs.find((tab) => tab.id === s.activeId) ?? null);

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
      {activeTab && <RepoToolbarActions key={activeTab.id} tab={activeTab} />}
      <IconButton
        icon={SquareTerminal}
        label={t("toolbar.commandLog")}
        shortcut={SHORTCUTS.toggleCommandLog}
        aria-pressed={open}
        aria-controls={open ? COMMAND_LOG_REGION_ID : undefined}
        className={styles.toggle}
        onClick={toggle}
      />
    </header>
  );
}
