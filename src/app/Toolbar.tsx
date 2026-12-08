import {
  ArchiveRestore,
  Archive,
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronDown,
  CloudDownload,
  GitBranchPlus,
  SquareTerminal,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { DropdownMenu, IconButton, MenuItem, Tooltip } from "../design/primitives";
import { isMac } from "../design/platform";
import type { ActionId, RepoAction } from "../features/actions/registry";
import { actionTooltip } from "../features/actions/actionTooltip";
import { useCommandLogAction, useRepoActions } from "../features/actions/useRepoActions";
import { useCommandLog } from "../features/command-log/store";
import { NetworkToolbarAction } from "../features/remotes/NetworkProgress";
import { useRunningOp } from "../features/remotes/useNetworkOps";
import { tutorialTarget, TUTORIAL_TARGETS } from "../features/tutorial/targets";
import type { TutorialTarget } from "../features/tutorial/targets";
import type { NetworkKind } from "../features/remotes/useNetworkOps";
import { HelpMenu } from "./HelpMenu";
import { useNativeMenu } from "./nativeMenuState";
import { useTabs } from "./store/tabs";
import type { RepoTab } from "./store/tabs";
import { TabBar } from "./TabBar";
import styles from "./Toolbar.module.css";

export const COMMAND_LOG_REGION_ID = "command-log-region";

export interface ToolbarProps {
  /** Content is scrolled under the toolbar: show the scroll-edge hairline. */
  scrolled?: boolean;
}

/**
 * The toolbar's Actions, in order (SPEC §3), with their compact label key and icon; a
 * network Action names the operation whose progress it shows.
 */
const TOOLBAR_ACTIONS: {
  id: ActionId;
  label: string;
  icon: LucideIcon;
  network?: NetworkKind;
  /** Where a Tutorial Mission's "Show me" can point. */
  target?: TutorialTarget;
}[] = [
  { id: "pull", label: "toolbar.pull", icon: ArrowDownToLine, network: "pull" },
  {
    id: "push",
    label: "toolbar.push",
    icon: ArrowUpFromLine,
    network: "push",
    target: TUTORIAL_TARGETS.toolbarPush,
  },
  { id: "fetch", label: "toolbar.fetch", icon: CloudDownload, network: "fetch" },
  {
    id: "newBranch",
    label: "toolbar.branch",
    icon: GitBranchPlus,
    target: TUTORIAL_TARGETS.toolbarBranch,
  },
  { id: "stash", label: "toolbar.stash", icon: Archive },
  { id: "popStash", label: "toolbar.pop", icon: ArchiveRestore },
];

const NETWORK_CLASSES = { button: styles.action, label: styles.actionLabel };

/** Push's other ways: Force Push (with Lease)…, from a chevron attached to Push. */
function PushOptions({ forcePush }: { forcePush: RepoAction }) {
  const { t } = useTranslation();
  return (
    <DropdownMenu label={t("toolbar.pushOptions")} icon={ChevronDown} className={styles.options}>
      <MenuItem
        onSelect={() => forcePush.perform()}
        destructive={forcePush.destructive}
        disabled={forcePush.disabled}
        hint={forcePush.disabledReason}
      >
        {forcePush.title}
      </MenuItem>
    </DropdownMenu>
  );
}

/**
 * One toolbar Action: icon over a short label, its tooltip giving the explanation, git
 * command and shortcut. A disabled Action stays focusable (`aria-disabled`) so its tooltip
 * can say why.
 */
function ToolbarAction({
  action,
  label,
  icon: Icon,
  target,
  iconOnly,
  pressed,
  controls,
}: {
  action: RepoAction;
  label: string;
  icon: LucideIcon;
  target?: TutorialTarget;
  /** Icon only, as the Command Log toggle: the label is just the accessible name. */
  iconOnly?: boolean;
  pressed?: boolean;
  controls?: string;
}) {
  if (iconOnly) {
    return (
      <IconButton
        icon={Icon}
        label={label}
        tooltip={actionTooltip(action)}
        aria-pressed={pressed}
        aria-controls={controls}
        className={styles.toggle}
        onClick={() => action.perform()}
      />
    );
  }
  return (
    <Tooltip {...actionTooltip(action)}>
      <button
        type="button"
        className={styles.action}
        aria-disabled={action.disabled || undefined}
        onClick={() => action.perform()}
        {...(target ? tutorialTarget(target) : {})}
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
  const op = useRunningOp(tab.repoId);
  const forcePush = actions.find((a) => a.id === "forcePush");
  return (
    <div role="group" aria-label={t("toolbar.actions")} className={styles.actions}>
      {TOOLBAR_ACTIONS.map(({ id, label, icon, network, target }) => {
        const action = actions.find((a) => a.id === id);
        if (!action) return null;
        if (network === undefined) {
          return (
            <ToolbarAction key={id} action={action} label={t(label)} icon={icon} target={target} />
          );
        }
        return (
          <div key={id} className={styles.pair} {...(target ? tutorialTarget(target) : {})}>
            <NetworkToolbarAction
              action={action}
              label={t(label)}
              icon={icon}
              op={op?.kind === network ? op : undefined}
              classes={NETWORK_CLASSES}
            />
            {id === "push" && forcePush && <PushOptions forcePush={forcePush} />}
          </div>
        );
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
  const commandLog = useCommandLogAction();
  const nativeMenuInstalled = useNativeMenu((s) => s.installed);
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
      <ToolbarAction
        action={commandLog}
        label={t("toolbar.commandLog")}
        icon={SquareTerminal}
        iconOnly
        pressed={open}
        controls={open ? COMMAND_LOG_REGION_ID : undefined}
      />
      {/* macOS has the native Help menu, unless it failed to install */}
      {(!isMac() || !nativeMenuInstalled) && <HelpMenu />}
    </header>
  );
}
