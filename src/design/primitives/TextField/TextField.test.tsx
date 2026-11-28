import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { TextField } from ".";

describe("TextField", () => {
  it("is labelled and reports typed values through onChange", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    function Controlled() {
      const [value, setValue] = useState("");
      return (
        <TextField
          label="Branch name"
          value={value}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
        />
      );
    }
    render(<Controlled />);

    await user.type(screen.getByLabelText("Branch name"), "fix");

    expect(onChange).toHaveBeenLastCalledWith("fix");
    expect(screen.getByLabelText("Branch name")).toHaveValue("fix");
  });

  it("exposes error as invalid state and description", () => {
    render(
      <TextField
        label="Branch name"
        value="a..b"
        onChange={() => {}}
        error="Name cannot contain “..”"
      />,
    );

    const input = screen.getByLabelText("Branch name");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription("Name cannot contain “..”");
  });
});
