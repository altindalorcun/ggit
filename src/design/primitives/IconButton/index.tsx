import clsx from "clsx";
import type { LucideIcon } from "lucide-react";
import type { ComponentPropsWithRef } from "react";
import { Tooltip } from "../Tooltip";
import styles from "./IconButton.module.css";

export interface IconButtonProps extends Omit<
  ComponentPropsWithRef<"button">,
  "children" | "aria-label"
> {
  icon: LucideIcon;
  /** Accessible name and tooltip text. */
  label: string;
  /** Shortcut shown in the tooltip, e.g. `"Mod+J"` (see `Kbd`). */
  shortcut?: string;
  size?: "sm" | "md";
}

export function IconButton({
  icon: Icon,
  label,
  shortcut,
  size = "md",
  type = "button",
  className,
  ...rest
}: IconButtonProps) {
  return (
    <Tooltip content={label} shortcut={shortcut}>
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
