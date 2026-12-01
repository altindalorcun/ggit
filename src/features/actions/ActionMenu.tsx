import { Fragment } from "react";
import { MenuItem, MenuSeparator } from "../../design/primitives";
import type { RepoAction } from "./registry";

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
        onSelect={action.perform}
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
