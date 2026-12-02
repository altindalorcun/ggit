import { render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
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

  it("gives focus back to what had it when it opened, once closed", async () => {
    function Opener() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Rename…
          </button>
          <Dialog open={open} onOpenChange={setOpen} title="Rename branch">
            <input aria-label="Branch name" />
          </Dialog>
        </>
      );
    }
    const user = userEvent.setup();
    render(<Opener />);
    const opener = screen.getByRole("button", { name: "Rename…" });
    await user.click(opener);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveFocus());

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("falls back to the main region when that element is gone", async () => {
    function Opener() {
      const [open, setOpen] = useState(false);
      return (
        <main>
          {!open && (
            <button type="button" onClick={() => setOpen(true)}>
              Rename…
            </button>
          )}
          <Dialog open={open} onOpenChange={setOpen} title="Rename branch">
            <input aria-label="Branch name" />
          </Dialog>
        </main>
      );
    }
    const user = userEvent.setup();
    render(<Opener />);
    await user.click(screen.getByRole("button", { name: "Rename…" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveFocus());

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(document.querySelector("main")).toHaveFocus());
  });
});
