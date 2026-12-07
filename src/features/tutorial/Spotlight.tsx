import { motion } from "motion/react";
import type { Variants } from "motion/react";
import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { spring, useReducedMotionSafe } from "../../design/motion";
import { findTarget } from "./targets";
import type { TutorialTarget } from "./targets";
import styles from "./Spotlight.module.css";

/** How long the ring stays before it fades away. */
export const SPOTLIGHT_MS = 4000;
/** The ring's gap around the target. */
const OFFSET = 4;

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Settles in from slightly larger, fades out in place; reduced motion only cross-fades. */
const ring: Variants = {
  hidden: { opacity: 0, scale: 1.06, transition: spring.default },
  shown: { opacity: 1, scale: 1, transition: spring.default },
};

function measure(el: HTMLElement | null): Box | null {
  if (el === null) return null;
  const r = el.getBoundingClientRect();
  return {
    left: r.left - OFFSET,
    top: r.top - OFFSET,
    width: r.width + OFFSET * 2,
    height: r.height + OFFSET * 2,
  };
}

/**
 * A ring around the element marked `target` (`data-tutorial-target`), following it as it
 * moves or resizes, for four seconds; mount it again (a new `key`) to show it again. A
 * target that is not on screen draws nothing. Purely visual: it never takes pointer
 * input or focus.
 */
export function Spotlight({ target }: { target: TutorialTarget | null }) {
  const variants = useReducedMotionSafe(ring);
  // Measured as it first renders, then again whenever the target moves.
  const [placed, setPlaced] = useState(() => ({
    target,
    box: target === null ? null : measure(findTarget(target)),
  }));
  const [shown, setShown] = useState(true);
  const box = placed.target === target ? placed.box : null;

  // Tracks the target while the ring shows; once it has faded, nothing listens any more.
  useLayoutEffect(() => {
    if (!shown) return;
    const el = target === null ? null : findTarget(target);
    if (el === null) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setPlaced({ target, box: measure(el) }));
    };
    // Scrolling it into view may have moved it.
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    // Capture: scrolling in any container moves the target on screen.
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [target, shown]);

  useLayoutEffect(() => {
    if (target !== null)
      findTarget(target)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [target]);

  useEffect(() => {
    const timer = setTimeout(() => setShown(false), SPOTLIGHT_MS);
    return () => clearTimeout(timer);
  }, []);

  if (box === null) return null;
  return createPortal(
    <div className={styles.layer} aria-hidden="true">
      <motion.div
        data-testid="spotlight-ring"
        data-state={shown ? "shown" : "hidden"}
        className={styles.ring}
        style={box}
        variants={variants}
        initial="hidden"
        animate={shown ? "shown" : "hidden"}
      />
    </div>,
    document.body,
  );
}
