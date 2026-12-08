import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { actionTooltip } from "./actionTooltip";
import type { RepoAction } from "./registry";

function action(over: Partial<RepoAction> = {}): RepoAction {
  return {
    id: "pull",
    title: "Pull",
    description: "Fetch and fast-forward.",
    command: "git pull --ff-only",
    shortcut: "Mod+Shift+L",
    disabled: false,
    perform: () => {},
    ...over,
  };
}

describe("actionTooltip", () => {
  it("gives an enabled Action's description, command and shortcut", () => {
    const tip = actionTooltip(action());
    render(<>{tip.content}</>);
    expect(screen.getByText("Fetch and fast-forward.")).toBeInTheDocument();
    expect(tip.command).toBe("git pull --ff-only");
    expect(tip.shortcut).toBe("Mod+Shift+L");
  });

  it("adds why a disabled Action is unavailable", () => {
    const tip = actionTooltip(action({ disabled: true, disabledReason: "No remote." }));
    const { container } = render(<>{tip.content}</>);
    expect(container).toHaveTextContent("Fetch and fast-forward.No remote.");
    expect(screen.getByText("No remote.")).toBeInTheDocument();
  });

  it("has no reason line when enabled, and no command for a non-git Action", () => {
    const tip = actionTooltip(action({ id: "toggleCommandLog", command: "", shortcut: undefined }));
    const { container } = render(<>{tip.content}</>);
    expect(container).toHaveTextContent(/^Fetch and fast-forward\.$/);
    expect(tip.command).toBe("");
    expect(tip.shortcut).toBeUndefined();
  });
});
