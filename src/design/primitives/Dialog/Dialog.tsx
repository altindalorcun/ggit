import * as RadixDialog from "@radix-ui/react-dialog";
import { AnimatePresence, motion } from "motion/react";
import type { Variants } from "motion/react";
import { useRef } from "react";
import type { ReactNode, RefObject } from "react";
import { spring, useReducedMotionSafe } from "../../motion";
import styles from "./Dialog.module.css";

const panelVariants: Variants = {
  hidden: { opacity: 0, scale: 0.96 },
  visible: { opacity: 1, scale: 1, transition: spring.default },
  // Leaves along the path it came in on, a little quicker
  exit: { opacity: 0, scale: 0.96, transition: spring.snappy },
};

const scrimVariants: Variants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: { duration: 0.2, ease: "easeOut" } },
  exit: { opacity: 0, transition: { duration: 0.15, ease: "easeOut" } },
};

/** Each mounted dialog's content and where it gives focus back to, for a dialog that follows it. */
const returnTargets = new Map<HTMLElement, RefObject<HTMLElement | null>>();

/**
 * Where a dialog opening with focus on `focused` gives focus back: when `focused` is in a
 * dialog that is closing (a dialog that led to this one, like a form to its Command
 * Preview), that dialog's own return target, since `focused` is about to go; otherwise
 * `focused` itself.
 */
function returnTargetFor(focused: Element | null, own: HTMLElement | null): HTMLElement | null {
  if (!(focused instanceof HTMLElement) || focused === document.body) return null;
  for (const [content, target] of returnTargets) {
    if (content !== own && content.dataset.state === "closed" && content.contains(focused)) {
      return target.current;
    }
  }
  return focused;
}

/**
 * Where focus goes when a dialog closes, asked at that moment (after the page settled
 * behind it): e.g. the row now in the place of one a write removed. `null` when it has no
 * better idea than the element that had focus as the dialog opened.
 */
export type ReturnFocus = () => HTMLElement | null;

/** Focuses `el`, making a container that isn't focusable programmatically focusable first. */
function focusElement(el: HTMLElement) {
  if (el.tabIndex < 0 && !el.hasAttribute("tabindex")) el.tabIndex = -1;
  el.focus({ preventScroll: true });
}

/**
 * Focus for after a dialog closes when what had focus before is gone: the main region
 * (made programmatically focusable if it isn't), so keyboard users aren't dropped on
 * `body`.
 */
function focusMainRegion() {
  const main = document.querySelector<HTMLElement>("main");
  if (main !== null) focusElement(main);
}

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  /** Footer buttons, trailing-aligned (primary action last, macOS order). */
  actions?: ReactNode;
  children?: ReactNode;
  /** `alertdialog` for confirmations: not dismissed by clicking the scrim. */
  role?: "dialog" | "alertdialog";
  /** Element to focus on open instead of the first focusable one. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /**
   * Where focus goes once closed, asked then; its answer wins over the element that had
   * focus as the dialog opened, which stays the fallback (then the main region).
   */
  returnFocus?: ReturnFocus;
  /** `wide` for a sheet with rows of controls (Settings). */
  size?: "default" | "wide";
}

/**
 * Modal dialog: focus trap, Esc closes, dimming scrim. Springs in from 0.96 with
 * a fade; reduced motion gets the fade only. Input is never blocked while it
 * closes: the exiting layers stop taking pointer events immediately. Once closed, focus
 * goes back to what had it when the dialog opened (or the main region if that is gone).
 * A dialog that opens as another closes takes over that one's return target, so a chain
 * (form, then Command Preview) ends where it started. A `returnFocus` resolver, asked as
 * the dialog closes, can name a better place (the row now where an acted-on row was).
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  actions,
  children,
  role = "dialog",
  initialFocusRef,
  returnFocus: resolveReturnFocus,
  size = "default",
}: DialogProps) {
  const panel = useReducedMotionSafe(panelVariants);
  const scrim = useReducedMotionSafe(scrimVariants);
  const contentRef = useRef<HTMLDivElement>(null);
  /** What had focus as the dialog opened. */
  const returnFocus = useRef<HTMLElement | null>(null);

  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <AnimatePresence>
        {open && (
          <RadixDialog.Portal forceMount>
            <RadixDialog.Overlay asChild forceMount>
              <motion.div
                className={styles.scrim}
                variants={scrim}
                initial="hidden"
                animate="visible"
                exit="exit"
              />
            </RadixDialog.Overlay>
            <div className={styles.positioner}>
              <RadixDialog.Content
                asChild
                forceMount
                role={role}
                {...(description ? {} : { "aria-describedby": undefined })}
                ref={(el: HTMLDivElement | null) => {
                  if (contentRef.current) returnTargets.delete(contentRef.current);
                  contentRef.current = el;
                  if (el) returnTargets.set(el, returnFocus);
                }}
                onOpenAutoFocus={(event) => {
                  // Called before focus moves in, so this is still what had it.
                  returnFocus.current = returnTargetFor(document.activeElement, contentRef.current);
                  if (initialFocusRef?.current) {
                    event.preventDefault();
                    initialFocusRef.current.focus();
                  }
                }}
                // Radix would focus the dialog's Trigger, and these dialogs have none.
                onCloseAutoFocus={(event) => {
                  event.preventDefault();
                  const target = returnFocus.current;
                  returnFocus.current = null;
                  // Something else (another dialog) already took focus: leave it there.
                  const focused = document.activeElement;
                  const ours =
                    focused === null ||
                    focused === document.body ||
                    (contentRef.current?.contains(focused) ?? false);
                  if (!ours) return;
                  const resolved = resolveReturnFocus?.() ?? null;
                  if (resolved?.isConnected) focusElement(resolved);
                  else if (target?.isConnected) target.focus();
                  else focusMainRegion();
                }}
                onPointerDownOutside={(event) => {
                  if (role === "alertdialog") event.preventDefault();
                }}
              >
                <motion.div
                  className={styles.panel}
                  data-size={size === "wide" ? "wide" : undefined}
                  variants={panel}
                  initial="hidden"
                  animate="visible"
                  exit="exit"
                >
                  <RadixDialog.Title className={styles.title}>{title}</RadixDialog.Title>
                  {description && (
                    <RadixDialog.Description className={styles.description}>
                      {description}
                    </RadixDialog.Description>
                  )}
                  {children && <div className={styles.body}>{children}</div>}
                  {actions && <div className={styles.actions}>{actions}</div>}
                </motion.div>
              </RadixDialog.Content>
            </div>
          </RadixDialog.Portal>
        )}
      </AnimatePresence>
    </RadixDialog.Root>
  );
}
