import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isMac } from "../../platform";
import { Kbd } from ".";

vi.mock("../../platform", () => ({ isMac: vi.fn() }));

describe("Kbd", () => {
  afterEach(() => {
    vi.mocked(isMac).mockReset();
  });

  it("renders ⌘ for Mod on macOS", () => {
    vi.mocked(isMac).mockReturnValue(true);
    render(<Kbd keys={["Mod", "Shift", "P"]} />);

    expect(screen.getByText("⌘")).toBeInTheDocument();
    expect(screen.getByText("⇧")).toBeInTheDocument();
    expect(screen.queryByText("Ctrl")).not.toBeInTheDocument();
  });

  it("renders Ctrl for Mod elsewhere", () => {
    vi.mocked(isMac).mockReturnValue(false);
    render(<Kbd keys={["Mod", "Shift", "P"]} />);

    expect(screen.getByText("Ctrl")).toBeInTheDocument();
    expect(screen.queryByText("⌘")).not.toBeInTheDocument();
  });
});
