import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button } from ".";

describe("Button", () => {
  it.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
  ])("pressing %s triggers onClick", async (_name, key) => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Fetch</Button>);

    screen.getByRole("button", { name: "Fetch" }).focus();
    await user.keyboard(key);

    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("loading sets aria-busy and disables the button", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Push
      </Button>,
    );

    const button = screen.getByRole("button", { name: "Push" });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toBeDisabled();

    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("defaults to type=button so it never submits a form by accident", () => {
    render(<Button>Stage</Button>);
    expect(screen.getByRole("button", { name: "Stage" })).toHaveAttribute("type", "button");
  });
});
