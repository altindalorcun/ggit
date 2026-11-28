import { renderHook } from "@testing-library/react";
import type { Variants } from "motion/react";
import { useReducedMotion } from "motion/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spring, useReducedMotionSafe } from "./motion";

vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("motion/react")>()),
  useReducedMotion: vi.fn(() => false),
}));

const variants: Variants = {
  hidden: { opacity: 0, scale: 0.96, y: 8 },
  visible: { opacity: 1, scale: 1, y: 0, x: 0, transition: spring.default },
};

describe("spring presets", () => {
  it("are critically damped by default; only momentum bounces", () => {
    expect(spring).toEqual({
      default: { type: "spring", bounce: 0, duration: 0.35 },
      snappy: { type: "spring", bounce: 0, duration: 0.25 },
      momentum: { type: "spring", bounce: 0.2, duration: 0.4 },
    });
  });
});

describe("useReducedMotionSafe", () => {
  afterEach(() => {
    vi.mocked(useReducedMotion).mockReturnValue(false);
  });

  it("returns the variants untouched when reduced motion is off", () => {
    const { result } = renderHook(() => useReducedMotionSafe(variants));
    expect(result.current).toBe(variants);
  });

  it("returns opacity-only variants when reduced motion is on", () => {
    vi.mocked(useReducedMotion).mockReturnValue(true);
    const { result } = renderHook(() => useReducedMotionSafe(variants));

    for (const name of ["hidden", "visible"]) {
      const variant = result.current[name] as Record<string, unknown>;
      expect(variant).not.toHaveProperty("scale");
      expect(variant).not.toHaveProperty("x");
      expect(variant).not.toHaveProperty("y");
    }
    expect(result.current.hidden).toMatchObject({ opacity: 0 });
    expect(result.current.visible).toMatchObject({ opacity: 1 });
    // Springs become a plain cross-fade (no physical motion).
    expect((result.current.visible as { transition: { type: string } }).transition.type).toBe(
      "tween",
    );
  });
});
