import { act, render, screen, waitForElementToBeRemoved } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useReducedMotion } from "motion/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Toaster, toast } from ".";

vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("motion/react")>()),
  useReducedMotion: vi.fn(() => false),
}));

describe("toast + Toaster", () => {
  afterEach(() => {
    act(() => toast.dismiss());
    vi.mocked(useReducedMotion).mockReturnValue(false);
  });

  it("rises from below by default", () => {
    render(<Toaster dismissLabel="Dismiss" />);
    act(() => {
      toast("Committed 3 files", { kind: "success" });
    });

    const item = screen.getByText("Committed 3 files").closest("li") as HTMLElement;
    expect(item.style.transform).toMatch(/translateY\(12px\)/);
  });

  it("only fades (no translate/scale) when reduced motion is on", () => {
    vi.mocked(useReducedMotion).mockReturnValue(true);
    render(<Toaster dismissLabel="Dismiss" />);
    act(() => {
      toast("Committed 3 files", { kind: "success" });
    });

    const item = screen.getByText("Committed 3 files").closest("li") as HTMLElement;
    expect(item.style.opacity).toBe("0");
    expect(item.style.transform).toMatch(/^(none)?$/);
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

  it("runs its action once and dismisses itself", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Toaster dismissLabel="Dismiss" />);
    act(() => {
      toast("Stopped watching", { action: { label: "Refresh", onClick } });
    });

    await user.click(screen.getByRole("button", { name: "Refresh" }));

    expect(onClick).toHaveBeenCalledTimes(1);
    await waitForElementToBeRemoved(() => screen.queryByText("Stopped watching"));
  });

  it("keeps a toast that carries an action until it is used or dismissed", async () => {
    vi.useFakeTimers();
    try {
      render(<Toaster dismissLabel="Dismiss" />);
      act(() => {
        toast("Checkout stopped", {
          kind: "error",
          duration: 50,
          action: { label: "Stash changes", onClick: () => {} },
        });
        toast("Fetched origin", { kind: "info", duration: 50 });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(screen.getByText("Checkout stopped")).toBeInTheDocument();
      // A toast without an action keeps its timing.
      expect(screen.queryByText("Fetched origin")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps raw details collapsed behind a disclosure button", async () => {
    const user = userEvent.setup();
    render(<Toaster dismissLabel="Dismiss" />);
    act(() => {
      toast("Commit failed", { kind: "error", details: { label: "Details", text: "fatal: x" } });
    });

    const disclosure = screen.getByRole("button", { name: "Details" });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("fatal: x")).not.toBeVisible();

    await user.click(disclosure);

    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("fatal: x")).toBeVisible();
  });
});
