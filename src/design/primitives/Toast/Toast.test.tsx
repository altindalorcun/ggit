import { act, render, screen, waitForElementToBeRemoved } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { Toaster, toast } from ".";

describe("toast + Toaster", () => {
  afterEach(() => {
    act(() => toast.dismiss());
  });

  it("announces success politely and errors assertively", () => {
    render(<Toaster dismissLabel="Dismiss" />);

    act(() => {
      toast("Pushed main to origin", { kind: "success" });
      toast("Push rejected", { kind: "error" });
    });

    expect(screen.getByText("Pushed main to origin").closest("[aria-live]")).toHaveAttribute(
      "aria-live",
      "polite",
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Push rejected");
  });

  it("can be dismissed with its button", async () => {
    const user = userEvent.setup();
    render(<Toaster dismissLabel="Dismiss" />);
    act(() => {
      toast("Fetched origin", { kind: "info" });
    });

    await user.click(screen.getByRole("button", { name: "Dismiss" }));

    await waitForElementToBeRemoved(() => screen.queryByText("Fetched origin"));
  });

  it("dismisses itself after its duration", async () => {
    render(<Toaster dismissLabel="Dismiss" />);
    act(() => {
      toast("Stash applied", { kind: "success", duration: 50 });
    });

    expect(screen.getByText("Stash applied")).toBeInTheDocument();
    await waitForElementToBeRemoved(() => screen.queryByText("Stash applied"));
  });
});
