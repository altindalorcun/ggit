import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Dialog } from ".";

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
