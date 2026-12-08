import clsx from "clsx";
import type { LucideIcon } from "lucide-react";
import type { ComponentPropsWithRef } from "react";
import { Tooltip } from "../Tooltip";
import type { TooltipProps } from "../Tooltip";
import styles from "./IconButton.module.css";

export interface IconButtonProps extends Omit<
  ComponentPropsWithRef<"button">,
  "children" | "aria-label"
> {
  icon: LucideIcon;
  /** Accessible name and tooltip text. */
  label: string;
  /** Tooltip explanation; defaults to `label`. */
  description?: string;
  /** The git command it runs, shown in the tooltip (see `Tooltip`). */
  command?: string;
  /** Shortcut shown in the tooltip, e.g. `"Mod+J"` (see `Kbd`). */
  shortcut?: string;
  size?: "sm" | "md";
  /** A ready-made tooltip (e.g. an Action's); replaces `description`, `command` and `shortcut`. */
  tooltip?: Omit<TooltipProps, "children">;
}

export function IconButton({
  icon: Icon,
  label,
  description,
  command,
  shortcut,
  size = "md",
  tooltip,
  type = "button",
  className,
  ...rest
}: IconButtonProps) {
  return (
    <Tooltip {...(tooltip ?? { content: description ?? label, command, shortcut })}>
      <button
        {...rest}
        type={type}
        aria-label={label}
        className={clsx(styles.button, styles[size], className)}
      >
        <Icon aria-hidden="true" size={size === "sm" ? 14 : 16} strokeWidth={1.75} />
      </button>
    </Tooltip>
  );
}
