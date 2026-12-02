import { Fragment } from "react";
import type { RepoTab } from "../../app/store/tabs";
import { MenuItem, MenuSeparator } from "../../design/primitives";
import type { RefTarget, RepoAction } from "./registry";
import { useTargetActions } from "./useRepoActions";

/**
 * Menu items for resolved Actions, in their order: shortcut on the trailing edge, the
 * reason under a disabled item, and destructive Actions set apart below a separator.
 * Use inside `ContextMenu items` or `DropdownMenu`.
 */
export function ActionMenuItems({ actions }: { actions: readonly RepoAction[] }) {
  return actions.map((action, i) => (
    <Fragment key={action.id}>
      {action.destructive && i > 0 && !actions[i - 1]?.destructive && <MenuSeparator />}
      <MenuItem
        onSelect={() => action.perform()}
        shortcut={action.shortcut}
        destructive={action.destructive}
        disabled={action.disabled}
        hint={action.disabledReason}
      >
        {action.title}
      </MenuItem>
    </Fragment>
  ));
}

/**
 * The Actions of one ref or commit as menu items. Resolved only while its menu is open,
 * so a long list of rows doesn't each follow the repository state.
 */
export function TargetActionItems({ tab, target }: { tab: RepoTab; target: RefTarget }) {
  return <ActionMenuItems actions={useTargetActions(tab, target)} />;
}
