import { render, screen } from "@testing-library/react";
import { RefreshCw } from "lucide-react";
import { describe, expect, it } from "vitest";
import { IconButton } from ".";

describe("IconButton", () => {
  it("has an accessible name equal to label", () => {
    render(<IconButton icon={RefreshCw} label="Fetch" />);

    const button = screen.getByRole("button", { name: "Fetch" });
    expect(button).toBeInTheDocument();
    // The glyph is decorative; the label carries the meaning.
    expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });
});
