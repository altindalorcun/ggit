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

  it("gives focus to what its returnFocus resolver names at close, over the stored element", async () => {
    function Opener({ resolve }: { resolve: () => HTMLElement | null }) {
      const [open, setOpen] = useState(false);
      return (
        <main>
          <button type="button" onClick={() => setOpen(true)}>
            Stage…
          </button>
          <button type="button">Neighbour</button>
          <Dialog open={open} onOpenChange={setOpen} title="Run?" returnFocus={resolve}>
            <input aria-label="Branch name" />
          </Dialog>
        </main>
      );
    }
    const user = userEvent.setup();
    let calls = 0;
    const resolve = () => {
      calls += 1;
      return screen.getByRole("button", { name: "Neighbour" });
    };
    render(<Opener resolve={resolve} />);
    await user.click(screen.getByRole("button", { name: "Stage…" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveFocus());
    // Asked only once the dialog closes, when the page has settled.
    expect(calls).toBe(0);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Neighbour" })).toHaveFocus());
  });

  it("falls back to the stored element when the resolver names nothing, and makes a container focusable", async () => {
    function Opener({ resolve }: { resolve: () => HTMLElement | null }) {
      const [open, setOpen] = useState(false);
      return (
        <main>
          <button type="button" onClick={() => setOpen(true)}>
            Stage…
          </button>
          <section aria-label="Changes" />
          <Dialog open={open} onOpenChange={setOpen} title="Run?" returnFocus={resolve}>
            <input aria-label="Branch name" />
          </Dialog>
        </main>
      );
    }
    const user = userEvent.setup();
    let target: "none" | "section" = "none";
    const resolve = () =>
      target === "none" ? null : screen.getByRole("region", { name: "Changes" });
    render(<Opener resolve={resolve} />);
    const opener = screen.getByRole("button", { name: "Stage…" });
    await user.click(opener);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());

    target = "section";
    await user.click(opener);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("region", { name: "Changes" })).toHaveFocus());
  });
});
