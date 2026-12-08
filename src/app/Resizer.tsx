import type { KeyboardEvent, PointerEvent } from "react";
import { useRef } from "react";
import { LAYOUT_LIMITS, useLayout, type LayoutRegion } from "./store/layout";
import styles from "./AppShell.module.css";

const STEP_PX = 8;
const BIG_STEP_PX = 32;

export interface ResizerProps {
  region: LayoutRegion;
  /** `x` resizes a width (vertical bar), `y` a height (horizontal bar). */
  axis: "x" | "y";
  /** +1 when moving the pointer right/down grows the region, -1 when it shrinks it. */
  direction: 1 | -1;
  label: string;
}

/**
 * Splitter between two regions. Tracks the pointer 1:1 from where it was grabbed
 * (pointer capture keeps tracking outside the bar) and is fully keyboard operable:
 * arrows step 8 px (Shift: 32 px), Home/End jump to the limits.
 */
export function Resizer({ region, axis, direction, label }: ResizerProps) {
  const size = useLayout((s) => s[region]);
  const setSize = useLayout((s) => s.setSize);
  const grab = useRef<{ pointer: number; size: number } | null>(null);
  const { min, max } = LAYOUT_LIMITS[region];

  const coord = (e: PointerEvent) => (axis === "x" ? e.clientX : e.clientY);

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    grab.current = { pointer: coord(e), size };
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    if (!grab.current) return;
    setSize(region, grab.current.size + (coord(e) - grab.current.pointer) * direction);
  }

  function onPointerEnd(e: PointerEvent<HTMLDivElement>) {
    grab.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? BIG_STEP_PX : STEP_PX;
    const towardEnd = axis === "x" ? "ArrowRight" : "ArrowDown";
    const towardStart = axis === "x" ? "ArrowLeft" : "ArrowUp";
    let next: number | null = null;
    if (e.key === towardEnd) next = size + step * direction;
    else if (e.key === towardStart) next = size - step * direction;
    else if (e.key === "Home") next = min;
    else if (e.key === "End") next = max;
    if (next === null) return;
    e.preventDefault();
    setSize(region, next);
  }

  return (
    // A focusable separator is the ARIA window-splitter pattern; the rule does not model it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="separator"
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      aria-label={label}
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-valuenow={size}
      aria-valuemin={min}
      aria-valuemax={max}
      data-axis={axis}
      className={styles.resizer}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onKeyDown={onKeyDown}
    />
  );
}
