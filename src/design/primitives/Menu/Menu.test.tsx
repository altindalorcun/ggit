import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ContextMenu, DropdownMenu, MenuItem, MenuSeparator } from ".";

vi.mock("../../platform", () => ({ isMac: () => true }));

function renderContextMenu(onCheckout = vi.fn(), onDelete = vi.fn()) {
  render(
    <ContextMenu
      items={
        <>
          <MenuItem onSelect={onCheckout} shortcut="Mod+Shift+O">
            Check Out
          </MenuItem>
          <MenuItem disabled hint="Already checked out" onSelect={vi.fn()}>
            Merge
          </MenuItem>
          <MenuSeparator />
          <MenuItem destructive onSelect={onDelete}>
            Delete
          </MenuItem>
        </>
      }
    >
      <button type="button">feat</button>
    </ContextMenu>,
  );
  return screen.getByRole("button", { name: "feat" });
}

describe("ContextMenu", () => {
  it("opens on right-click with shortcuts, hints and destructive styling", async () => {
    const user = userEvent.setup();
    const row = renderContextMenu();
    await user.pointer({ keys: "[MouseRight]", target: row });

    const menu = await screen.findByRole("menu");
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "Check Out⌘⇧O",
      "MergeAlready checked out",
      "Delete",
    ]);
    expect(items[1]).toHaveAttribute("aria-disabled", "true");
    expect(items[2]).toHaveAttribute("data-destructive");
    expect(menu).toBeInTheDocument();
  });

  it("opens from the keyboard with Shift+F10 and the Menu key", async () => {
    const user = userEvent.setup();
    const row = renderContextMenu();
    row.focus();
    await user.keyboard("{Shift>}{F10}{/Shift}");
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    row.focus();
    fireEvent.keyDown(row, { key: "ContextMenu" });
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("returns focus to the trigger when Esc closes a keyboard-opened menu", async () => {
    const user = userEvent.setup();
    const row = renderContextMenu();
    row.focus();
    await user.keyboard("{Shift>}{F10}{/Shift}");
    const menu = await screen.findByRole("menu");
    expect(menu.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(row).toHaveFocus();
  });

  it("runs the highlighted item with the arrow keys and Enter, skipping disabled ones", async () => {
    const user = userEvent.setup();
    const onCheckout = vi.fn();
    const onDelete = vi.fn();
    const row = renderContextMenu(onCheckout, onDelete);
    row.focus();
    await user.keyboard("{Shift>}{F10}{/Shift}");
    await screen.findByRole("menu");

    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onCheckout).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("DropdownMenu", () => {
  it("opens from its More button and runs an item", async () => {
    const user = userEvent.setup();
    const onRename = vi.fn();
    render(
      <DropdownMenu label="More actions for feat">
        <MenuItem onSelect={onRename}>Rename…</MenuItem>
      </DropdownMenu>,
    );
    await user.click(screen.getByRole("button", { name: "More actions for feat" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename…" }));
    expect(onRename).toHaveBeenCalledTimes(1);
  });

  it("returns focus to its More button when Esc closes it", async () => {
    const user = userEvent.setup();
    render(
      <DropdownMenu label="More actions for feat">
        <MenuItem onSelect={vi.fn()}>Rename…</MenuItem>
      </DropdownMenu>,
    );
    const more = screen.getByRole("button", { name: "More actions for feat" });
    more.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("menuitem", { name: "Rename…" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(more).toHaveFocus();
  });
});
