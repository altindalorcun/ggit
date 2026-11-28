import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { RiskyActionDialog } from ".";

function renderRisky() {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(
    <RiskyActionDialog
      open
      title="Force push to origin/main?"
      consequence="This overwrites 3 commits on the remote that are not in your branch."
      command="git push --force-with-lease origin main"
      confirmLabel="Force Push"
      cancelLabel="Cancel"
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
  );
  return { onConfirm, onCancel };
}

describe("RiskyActionDialog", () => {
  it("focuses Cancel by default", () => {
    renderRisky();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("renders the consequence text and the git command", () => {
    renderRisky();
    expect(
      screen.getByText("This overwrites 3 commits on the remote that are not in your branch."),
    ).toBeInTheDocument();
    expect(screen.getByText("git push --force-with-lease origin main")).toBeInTheDocument();
  });

  it("confirm calls onConfirm exactly once, even on a double click", async () => {
    const user = userEvent.setup();
    const { onConfirm, onCancel } = renderRisky();

    await user.dblClick(screen.getByRole("button", { name: "Force Push" }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("Esc cancels", async () => {
    const user = userEvent.setup();
    const { onConfirm, onCancel } = renderRisky();

    await user.keyboard("{Escape}");

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
