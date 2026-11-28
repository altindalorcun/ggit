import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useReducedMotion } from "motion/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog } from ".";

vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("motion/react")>()),
  useReducedMotion: vi.fn(() => false),
}));

function renderDialog(onOpenChange = vi.fn()) {
  render(
    <Dialog
      open
      onOpenChange={onOpenChange}
      title="Rename branch"
      description="Choose a new name for feature/login."
      actions={<button type="button">Rename</button>}
    >
      <input aria-label="Branch name" />
    </Dialog>,
  );
  return onOpenChange;
}

describe("Dialog", () => {
  afterEach(() => {
    vi.mocked(useReducedMotion).mockReturnValue(false);
  });

  it("springs in from a smaller scale by default", () => {
    renderDialog();
    expect(screen.getByRole("dialog").style.transform).toMatch(/scale\(0\.96\)/);
  });

  it("only fades (no scale transform) when reduced motion is on", () => {
    vi.mocked(useReducedMotion).mockReturnValue(true);
    renderDialog();

    const panel = screen.getByRole("dialog");
    expect(panel.style.opacity).toBe("0");
    expect(panel.style.transform).toMatch(/^(none)?$/);
  });

  it("Esc calls onOpenChange(false)", async () => {
    const user = userEvent.setup();
    const onOpenChange = renderDialog();

    await user.keyboard("{Escape}");

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("moves focus inside the dialog on open", () => {
    renderDialog();

    const dialog = screen.getByRole("dialog", { name: "Rename branch" });
    expect(dialog).toHaveAccessibleDescription("Choose a new name for feature/login.");
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });
});
