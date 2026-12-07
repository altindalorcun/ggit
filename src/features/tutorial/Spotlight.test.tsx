import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Spotlight } from "./Spotlight";
import { MISSION_TARGETS, TUTORIAL_TARGETS } from "./targets";
import { MISSIONS } from "./missions";

function target(name: string, rect: { left: number; top: number; width: number; height: number }) {
  const el = document.createElement("div");
  el.setAttribute("data-tutorial-target", name);
  el.getBoundingClientRect = () =>
    ({
      ...rect,
      x: rect.left,
      y: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      toJSON: () => ({}),
    }) as DOMRect;
  document.body.append(el);
  return el;
}

describe("Spotlight", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("rings the target's rect, 4 px outside it", () => {
    target("toolbarPush", { left: 100, top: 20, width: 60, height: 30 });
    render(<Spotlight target="toolbarPush" />);
    const ring = screen.getByTestId("spotlight-ring");
    expect(ring.style.left).toBe("96px");
    expect(ring.style.top).toBe("16px");
    expect(ring.style.width).toBe("68px");
    expect(ring.style.height).toBe("38px");
    expect(ring.closest("[aria-hidden='true']")).not.toBeNull();
  });

  it("renders nothing for a target that is not on screen, or none", () => {
    const { rerender } = render(<Spotlight target="localBranches" />);
    expect(screen.queryByTestId("spotlight-ring")).toBeNull();
    rerender(<Spotlight target={null} />);
    expect(screen.queryByTestId("spotlight-ring")).toBeNull();
  });

  it("follows the target when the page scrolls", () => {
    const el = target("stage", { left: 10, top: 10, width: 20, height: 20 });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    render(<Spotlight target="stage" />);
    el.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 110,
        width: 20,
        height: 20,
        x: 10,
        y: 110,
        right: 30,
        bottom: 130,
      }) as DOMRect;
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(screen.getByTestId("spotlight-ring").style.top).toBe("106px");
  });

  it("stops following the target once it has faded", () => {
    vi.useFakeTimers();
    const el = target("stage", { left: 10, top: 10, width: 20, height: 20 });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    render(<Spotlight target="stage" />);
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    el.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 300,
        width: 20,
        height: 20,
        x: 10,
        y: 300,
        right: 30,
        bottom: 320,
      }) as DOMRect;
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(screen.getByTestId("spotlight-ring").style.top).toBe("6px");
  });

  it("goes away after 4 seconds", () => {
    vi.useFakeTimers();
    target("toolbarBranch", { left: 0, top: 0, width: 10, height: 10 });
    render(<Spotlight target="toolbarBranch" />);
    expect(screen.getByTestId("spotlight-ring").dataset.state).toBe("shown");
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(screen.getByTestId("spotlight-ring").dataset.state).toBe("hidden");
  });

  it("maps every Mission to a known target or none", () => {
    const names = new Set<string>(Object.values(TUTORIAL_TARGETS));
    for (const id of MISSIONS) {
      const t = MISSION_TARGETS[id];
      expect(t === null || names.has(t)).toBe(true);
    }
  });
});
