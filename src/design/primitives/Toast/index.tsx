import clsx from "clsx";
import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type { Variants } from "motion/react";
import { useEffect, useId, useState } from "react";
import { create } from "zustand";
import { spring, useReducedMotionSafe } from "../../motion";
import styles from "./Toast.module.css";

export type ToastKind = "success" | "error" | "info";

export interface ToastOptions {
  kind?: ToastKind;
  /**
   * Milliseconds before auto-dismiss. Defaults: 4 s, errors 8 s. Paused while
   * hovered/focused. Ignored for a toast with an `action`: it stays until used or dismissed.
   */
  duration?: number;
  /**
   * One follow-up action (e.g. "Refresh"); clicking it also dismisses the toast. A toast
   * that offers one never dismisses itself: the user may still want it.
   */
  action?: { label: string; onClick: () => void };
  /** Raw detail (e.g. git's stderr) behind a disclosure button labelled `label`. */
  details?: { label: string; text: string };
}

interface ToastEntry {
  id: number;
  message: string;
  kind: ToastKind;
  duration: number;
  action?: ToastOptions["action"];
  details?: ToastOptions["details"];
}

/** At most this many toasts on screen; older ones make way. */
const MAX_VISIBLE = 3;

const useToastStore = create<{ toasts: ToastEntry[] }>(() => ({ toasts: [] }));
let nextId = 1;

/** Show a subtle completion toast. Returns its id (for `toast.dismiss(id)`). */
export function toast(
  message: string,
  { kind = "info", duration, action, details }: ToastOptions = {},
): number {
  const id = nextId++;
  const entry: ToastEntry = {
    id,
    message,
    kind,
    duration: duration ?? (kind === "error" ? 8000 : 4000),
    action,
    details,
  };
  useToastStore.setState((s) => ({ toasts: [...s.toasts, entry].slice(-MAX_VISIBLE) }));
  return id;
}

/** Dismiss one toast, or all of them when called without an id. */
toast.dismiss = (id?: number): void => {
  useToastStore.setState((s) => ({
    toasts: id === undefined ? [] : s.toasts.filter((t) => t.id !== id),
  }));
};

const ICONS = { success: CircleCheck, error: CircleAlert, info: Info } as const;

// Rises from and returns to the bottom edge: same path in and out.
const toastVariants: Variants = {
  hidden: { opacity: 0, y: 12, scale: 0.98 },
  visible: { opacity: 1, y: 0, scale: 1, transition: spring.default },
  exit: { opacity: 0, y: 12, scale: 0.98, transition: spring.snappy },
};

function ToastRow({
  entry,
  dismissLabel,
  variants,
  animateLayout,
}: {
  entry: ToastEntry;
  dismissLabel: string;
  variants: Variants;
  /** Off under reduced motion: siblings jump into place instead of sliding. */
  animateLayout: boolean;
}) {
  const [paused, setPaused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();

  // Hovered, focused or showing its details: the reader isn't done with it yet. One that
  // offers an action waits for the user.
  const holding = paused || expanded || entry.action !== undefined;
  useEffect(() => {
    if (holding) return;
    const timer = setTimeout(() => toast.dismiss(entry.id), entry.duration);
    return () => clearTimeout(timer);
  }, [holding, entry.id, entry.duration]);

  const Icon = ICONS[entry.kind];
  const { action, details } = entry;

  return (
    <motion.li
      layout={animateLayout}
      className={styles.item}
      variants={variants}
      initial="hidden"
      animate="visible"
      exit="exit"
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <div className={styles.toast} role={entry.kind === "error" ? "alert" : undefined}>
        <Icon
          aria-hidden="true"
          size={16}
          strokeWidth={2}
          className={clsx(styles.icon, styles[entry.kind])}
        />
        <div className={styles.body}>
          <span className={styles.message}>{entry.message}</span>
          {(details || action) && (
            <div className={styles.controls}>
              {details && (
                <button
                  type="button"
                  className={styles.link}
                  aria-expanded={expanded}
                  aria-controls={detailsId}
                  onClick={() => setExpanded((v) => !v)}
                >
                  {details.label}
                </button>
              )}
              {action && (
                <button
                  type="button"
                  className={styles.link}
                  onClick={() => {
                    action.onClick();
                    toast.dismiss(entry.id);
                  }}
                >
                  {action.label}
                </button>
              )}
            </div>
          )}
          {details && (
            <pre id={detailsId} className={styles.details} hidden={!expanded}>
              {details.text}
            </pre>
          )}
        </div>
        <button
          type="button"
          className={styles.dismiss}
          aria-label={dismissLabel}
          onClick={() => toast.dismiss(entry.id)}
        >
          <X aria-hidden="true" size={12} strokeWidth={2} />
        </button>
      </div>
    </motion.li>
  );
}

export interface ToasterProps {
  /** Accessible name for each toast's close button (localized by the caller). */
  dismissLabel: string;
}

/** Mount once near the app root. */
export function Toaster({ dismissLabel }: ToasterProps) {
  const toasts = useToastStore((s) => s.toasts);
  const variants = useReducedMotionSafe(toastVariants);
  const reduced = useReducedMotion() ?? false;

  return (
    <div className={styles.viewport} aria-live="polite" aria-relevant="additions text">
      <ol className={styles.list}>
        <AnimatePresence initial={false}>
          {toasts.map((entry) => (
            <ToastRow
              key={entry.id}
              entry={entry}
              dismissLabel={dismissLabel}
              variants={variants}
              animateLayout={!reduced}
            />
          ))}
        </AnimatePresence>
      </ol>
    </div>
  );
}
