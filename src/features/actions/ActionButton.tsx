import clsx from "clsx";
import { Button, Tooltip } from "../../design/primitives";
import type { ButtonVariant } from "../../design/primitives";
import type { RepoAction } from "./registry";
import styles from "./ActionButton.module.css";

export interface ActionButtonProps {
  action: RepoAction;
  variant?: ButtonVariant;
  className?: string;
}

/**
 * A small button that runs one Action, titled by it. Its tooltip gives the one-line
 * explanation, why it is unavailable (when it is) and the git command. A disabled Action
 * stays focusable (`aria-disabled`) so its tooltip can say why; a destructive one reads red.
 */
export function ActionButton({ action, variant = "secondary", className }: ActionButtonProps) {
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
      <Button
        variant={variant}
        size="sm"
        aria-disabled={action.disabled || undefined}
        data-action={action.id}
        className={clsx(styles.button, action.destructive && styles.destructive, className)}
        onClick={() => action.perform()}
      >
        {action.title}
      </Button>
    </Tooltip>
  );
}
