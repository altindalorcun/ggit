import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { Resizer } from "./Resizer";
import { LAYOUT_LIMITS, useLayout } from "./store/layout";

describe("Resizer", () => {
  beforeEach(() => {
    localStorage.clear();
    useLayout.setState(useLayout.getInitialState());
    // A roomy window so only the static limits apply.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 2000 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 1200 });
  });

  it("is a keyboard-operable separator", async () => {
    const user = userEvent.setup();
    render(<Resizer region="sidebar" axis="x" direction={1} label="Resize sidebar" />);
    const bar = screen.getByRole("separator", { name: "Resize sidebar" });
    const start = useLayout.getState().sidebar;
    expect(bar).toHaveAttribute("aria-valuenow", String(start));

    bar.focus();
    await user.keyboard("{ArrowRight}");
    expect(useLayout.getState().sidebar).toBe(start + 8);
    await user.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(useLayout.getState().sidebar).toBe(start + 8 - 32);
    await user.keyboard("{End}");
    expect(useLayout.getState().sidebar).toBe(LAYOUT_LIMITS.sidebar.max);
  });

  it("inverts arrows for regions that grow toward the start", async () => {
    const user = userEvent.setup();
    render(<Resizer region="commandLog" axis="y" direction={-1} label="Resize Command Log" />);
    const start = useLayout.getState().commandLog;
    screen.getByRole("separator").focus();
    await user.keyboard("{ArrowUp}");
    expect(useLayout.getState().commandLog).toBe(start + 8);
  });
});
