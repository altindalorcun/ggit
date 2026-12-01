import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useTabs } from "../../app/store/tabs";
import { ActionDialogHost } from "./ActionDialogHost";
import type { ActionDialogComponents } from "./ActionDialogHost";
import { useActionDialogs } from "./dialogs";

const TAB = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };

const components: ActionDialogComponents = {
  renameBranch: ({ dialog, tab, open, onClose }) => (
    <div role="dialog" data-open={open}>
      rename {dialog.name} in {tab.name}
      <button type="button" onClick={onClose}>
        close
      </button>
    </div>
  ),
};

describe("ActionDialogHost", () => {
  beforeEach(() => {
    useActionDialogs.setState({ current: null });
    useTabs.setState({ tabs: [TAB], activeId: TAB.id });
  });

  it("shows the registered dialog for the open kind, with its tab", () => {
    render(<ActionDialogHost components={components} />);
    act(() => useActionDialogs.getState().open({ kind: "renameBranch", name: "feat" }, TAB.id));
    expect(screen.getByRole("dialog")).toHaveTextContent("rename feat in a");
    expect(screen.getByRole("dialog")).toHaveAttribute("data-open", "true");

    act(() => screen.getByRole("button", { name: "close" }).click());
    expect(useActionDialogs.getState().current).toBeNull();
    // Stays mounted, closed, so it can animate out.
    expect(screen.getByRole("dialog")).toHaveAttribute("data-open", "false");
  });

  it("renders nothing for a kind with no registered dialog", () => {
    render(<ActionDialogHost components={components} />);
    act(() => useActionDialogs.getState().open({ kind: "stash" }, TAB.id));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes a dialog whose tab is gone", () => {
    render(<ActionDialogHost components={components} />);
    act(() => useActionDialogs.getState().open({ kind: "renameBranch", name: "x" }, "tab:/gone"));
    expect(useActionDialogs.getState().current).toBeNull();
  });
});
