import * as RadixDialog from "@radix-ui/react-dialog";
import { AnimatePresence, motion } from "motion/react";
import type { Variants } from "motion/react";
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
}

/**
 * Modal dialog: focus trap, Esc closes, dimming scrim. Springs in from 0.96 with
 * a fade; reduced motion gets the fade only. Input is never blocked while it
 * closes: the exiting layers stop taking pointer events immediately.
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
}: DialogProps) {
  const panel = useReducedMotionSafe(panelVariants);
  const scrim = useReducedMotionSafe(scrimVariants);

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
                onOpenAutoFocus={(event) => {
                  if (initialFocusRef?.current) {
                    event.preventDefault();
                    initialFocusRef.current.focus();
                  }
                }}
                onPointerDownOutside={(event) => {
                  if (role === "alertdialog") event.preventDefault();
                }}
              >
                <motion.div
                  className={styles.panel}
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
