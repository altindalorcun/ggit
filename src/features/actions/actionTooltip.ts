import { createElement, Fragment } from "react";
import { TooltipReason } from "../../design/primitives";
import type { TooltipProps } from "../../design/primitives";
import type { RepoAction } from "./registry";

/**
 * The tooltip every Action control shows: its one-line explanation, why it is unavailable
 * (when it is), the git command (empty for an Action that runs none) and its shortcut.
 */
export function actionTooltip(action: RepoAction): Omit<TooltipProps, "children"> {
  return {
    content: createElement(
      Fragment,
      null,
      action.description,
      action.disabledReason && createElement(TooltipReason, null, action.disabledReason),
    ),
    command: action.command,
    shortcut: action.shortcut,
  };
}
