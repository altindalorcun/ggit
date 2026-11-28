import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Tooltip } from ".";

function renderPull() {
  render(
    <Tooltip
      content="Pull changes from upstream"
      command="git pull --ff-only"
      shortcut="Mod+Shift+P"
    >
      <button type="button">Pull</button>
    </Tooltip>,
  );
  return screen.getByRole("button", { name: "Pull" });
}

describe("Tooltip", () => {
  it("opens instantly on focus and shows the explanation and git command", async () => {
    const user = userEvent.setup();
    const trigger = renderPull();

    await user.tab();
    expect(trigger).toHaveFocus();

    // Synchronous query: focus must not wait for the hover delay.
    const tooltip = screen.getByRole("tooltip");
    expect(within(tooltip).getByText("Pull changes from upstream")).toBeInTheDocument();
    expect(within(tooltip).getByText("git pull --ff-only")).toBeVisible();
    expect(trigger).toHaveAccessibleDescription(/git pull --ff-only/);
  });

  it("waits for the hover delay before opening on pointer hover", async () => {
    const user = userEvent.setup();
    const trigger = renderPull();

    await user.hover(trigger);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
  });
});
