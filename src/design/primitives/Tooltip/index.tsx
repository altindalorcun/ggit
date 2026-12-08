import * as RadixTooltip from "@radix-ui/react-tooltip";
import { createContext, useContext } from "react";
import type { ReactElement, ReactNode } from "react";
import { Kbd } from "../Kbd";
import styles from "./Tooltip.module.css";

const HOVER_DELAY_MS = 500;
/** Moving between adjacent triggers within this window opens the next tooltip instantly. */
const SKIP_DELAY_MS = 300;

const HasProvider = createContext(false);

/** Optional app-level provider; shares the hover/skip delay across all tooltips. */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return (
    <RadixTooltip.Provider delayDuration={HOVER_DELAY_MS} skipDelayDuration={SKIP_DELAY_MS}>
      <HasProvider.Provider value={true}>{children}</HasProvider.Provider>
    </RadixTooltip.Provider>
  );
}

/** The tooltip's second line: why the Action is unavailable. */
export function TooltipReason({ children }: { children: ReactNode }) {
  return <span className={styles.reason}>{children}</span>;
}

export interface TooltipProps {
  /** Short explanation of what the trigger does. */
  content: ReactNode;
  /** The git command the action runs, shown in monospace (e.g. `git pull --ff-only`). */
  command?: string;
  /** Shortcut as `+`-joined key names, e.g. `"Mod+Shift+P"` (see `Kbd`). */
  shortcut?: string;
  side?: "top" | "right" | "bottom" | "left";
  /** A single focusable element that accepts a ref (e.g. a `<button>`). */
  children: ReactElement;
}

/**
 * Opens after 500 ms of hover, instantly on keyboard focus. Scales out of the
 * trigger (transform-origin follows the side it opened on) and back into it.
 */
export function Tooltip({ content, command, shortcut, side = "bottom", children }: TooltipProps) {
  const hasProvider = useContext(HasProvider);

  const tooltip = (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className={styles.content}
        >
          <span className={styles.row}>
            <span className={styles.text}>{content}</span>
            {shortcut && <Kbd keys={shortcut.split("+")} className={styles.shortcut} />}
          </span>
          {command && <code className={styles.command}>{command}</code>}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );

  return hasProvider ? tooltip : <TooltipProvider>{tooltip}</TooltipProvider>;
}
