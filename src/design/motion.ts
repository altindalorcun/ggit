import { useReducedMotion } from "motion/react";
import type { TargetAndTransition, Transition, Variant, Variants } from "motion/react";
import { useMemo } from "react";

/**
 * Spring presets. Critically damped (`bounce: 0`) by default: UI settles without
 * overshoot. Only `momentum` bounces, and only for gestures that carried velocity
 * (a flick or drag release).
 */
export const spring = {
  default: { type: "spring", bounce: 0, duration: 0.35 },
  snappy: { type: "spring", bounce: 0, duration: 0.25 },
  momentum: { type: "spring", bounce: 0.2, duration: 0.4 },
} as const satisfies Record<string, Transition>;

/** Reduced-motion replacement for any transition: a short cross-fade. */
export const crossFade = {
  type: "tween",
  ease: "easeOut",
  duration: 0.15,
} as const satisfies Transition;

function opacityOnly(target: TargetAndTransition): TargetAndTransition {
  const out: TargetAndTransition = {};
  if ("opacity" in target) out.opacity = target.opacity;
  if (target.transitionEnd && "opacity" in target.transitionEnd) {
    out.transitionEnd = { opacity: target.transitionEnd.opacity };
  }
  if ("opacity" in out) out.transition = crossFade;
  return out;
}

function reduceVariant(variant: Variant): Variant {
  if (typeof variant === "function") {
    return (...args: Parameters<typeof variant>) => {
      const resolved = variant(...args);
      return typeof resolved === "string" ? resolved : opacityOnly(resolved);
    };
  }
  return opacityOnly(variant);
}

/**
 * Returns `variants` unchanged, or (when the user prefers reduced motion) a copy
 * that keeps only opacity and swaps springs for a cross-fade: no scale, no
 * translation, no rotation. Pass a stable (module-level) object.
 */
export function useReducedMotionSafe<V extends Variants>(variants: V): V {
  const reduced = useReducedMotion() ?? false;
  return useMemo(() => {
    if (!reduced) return variants;
    const out: Variants = {};
    for (const [name, variant] of Object.entries(variants)) out[name] = reduceVariant(variant);
    return out as V;
  }, [reduced, variants]);
}
