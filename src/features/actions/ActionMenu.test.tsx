import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ContextMenu } from "../../design/primitives";
import { ActionMenuItems } from "./ActionMenu";
import type { RepoAction } from "./registry";

vi.mock("../../design/platform", () => ({ isMac: () => false, isWindows: () => false }));

const action = (over: Partial<RepoAction> & Pick<RepoAction, "id" | "title">): RepoAction => ({
  description: "d",
  command: "git x",
  disabled: false,
  perform: vi.fn(),
  ...over,
});

describe("ActionMenuItems", () => {
  it("lists Actions with shortcuts and reasons, destructive ones after a separator", async () => {
    const user = userEvent.setup();
    const remove = action({ id: "deleteBranch", title: "Delete feat…", destructive: true });
    render(
      <ContextMenu
        items={
          <ActionMenuItems
            actions={[
              action({
                id: "checkout",
                title: "Check Out main",
                disabled: true,
                disabledReason: "main is already checked out.",
              }),
              action({
                id: "newBranchHere",
                title: "Create Branch Here…",
                shortcut: "Mod+Shift+N",
              }),
              remove,
            ]}
          />
        }
      >
        <button type="button">main</button>
      </ContextMenu>,
    );
    await user.pointer({
      keys: "[MouseRight]",
      target: screen.getByRole("button", { name: "main" }),
    });
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "Check Out mainmain is already checked out.",
      "Create Branch Here…Ctrl+Shift+N",
      "Delete feat…",
    ]);
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    await user.click(items[2] as HTMLElement);
    expect(remove.perform).toHaveBeenCalledTimes(1);
  });
});
