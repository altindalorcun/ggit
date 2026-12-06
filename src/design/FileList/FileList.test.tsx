import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FileList, VIRTUALIZE_ABOVE } from "./index";

interface Item {
  path: string;
}

const items = (n: number): Item[] =>
  Array.from({ length: n }, (_, i) => ({ path: `dir/file-${String(i).padStart(4, "0")}.ts` }));

function renderList(
  list: Item[],
  extra: Partial<Parameters<typeof FileList<Item>>[0]> = {},
): { onRowClick: ReturnType<typeof vi.fn> } {
  const onRowClick = vi.fn();
  render(
    <div style={{ height: 400, display: "flex" }}>
      <FileList<Item>
        items={list}
        getKey={(i) => i.path}
        label="Files"
        renderRow={(i) => <span>{i.path}</span>}
        onRowClick={onRowClick}
        {...extra}
      />
    </div>,
  );
  return { onRowClick };
}

const sizes = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
};

describe("FileList", () => {
  beforeAll(() => {
    // jsdom has no layout: give the scroller a 400px viewport for the virtualizer.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 400,
    });
  });

  afterAll(() => {
    if (sizes.clientHeight) {
      Object.defineProperty(HTMLElement.prototype, "clientHeight", sizes.clientHeight);
    }
  });

  it("renders every row up to the virtualization threshold", () => {
    renderList(items(VIRTUALIZE_ABOVE));
    const list = screen.getByRole("list", { name: "Files" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(VIRTUALIZE_ABOVE);
  });

  it("FileList with 1,000 entries renders fewer than 100 rows", () => {
    renderList(items(1000));
    const list = screen.getByRole("list", { name: "Files" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
  });

  it("brings far rows in as the list scrolls", async () => {
    renderList(items(1000));
    const list = screen.getByRole("list", { name: "Files" });
    const scroller = list.closest("[data-scroller]") ?? list;
    scroller.scrollTop = 26 * 800;
    fireEvent.scroll(scroller);
    expect(await screen.findByText("dir/file-0800.ts")).toBeInTheDocument();
    expect(screen.queryByText("dir/file-0000.ts")).not.toBeInTheDocument();
  });

  it("tags each row with its key, for finding it from outside the list", () => {
    renderList(items(2));
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("data-key"))).toEqual([
      "dir/file-0000.ts",
      "dir/file-0001.ts",
    ]);
  });

  it("has one tab stop and moves focus with the arrow keys", async () => {
    const user = userEvent.setup();
    renderList(items(5));
    const rows = screen.getAllByRole("button");
    expect(rows.filter((r) => r.tabIndex === 0)).toHaveLength(1);
    rows[0]?.focus();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("button", { name: "dir/file-0002.ts" })).toHaveFocus();
    await user.keyboard("{End}");
    expect(screen.getByRole("button", { name: "dir/file-0004.ts" })).toHaveFocus();
    await user.keyboard("{Home}");
    expect(screen.getByRole("button", { name: "dir/file-0000.ts" })).toHaveFocus();
  });

  it("makes the focused row's actions reachable with Tab", async () => {
    const user = userEvent.setup();
    renderList(items(3), {
      renderActions: (i, { tabIndex }) => (
        <button type="button" tabIndex={tabIndex}>
          {`Stage ${i.path}`}
        </button>
      ),
    });
    screen.getByRole("button", { name: "dir/file-0000.ts" }).focus();
    await user.keyboard("{ArrowDown}");
    await user.tab();
    expect(screen.getByRole("button", { name: "Stage dir/file-0001.ts" })).toHaveFocus();
    // Other rows' actions are not tab stops.
    expect(screen.getByRole("button", { name: "Stage dir/file-0000.ts" })).toHaveAttribute(
      "tabindex",
      "-1",
    );
  });

  it("passes clicks with their modifier keys", async () => {
    const user = userEvent.setup();
    const { onRowClick } = renderList(items(3));
    await user.keyboard("{Shift>}");
    await user.click(screen.getByRole("button", { name: "dir/file-0001.ts" }));
    await user.keyboard("{/Shift}");
    expect(onRowClick).toHaveBeenCalledTimes(1);
    const [item, event] = onRowClick.mock.calls[0] ?? [];
    expect(item).toEqual({ path: "dir/file-0001.ts" });
    expect((event as MouseEvent).shiftKey).toBe(true);
  });

  it("keeps focus in the list when the focused row goes away", () => {
    const list = items(4);
    const props = {
      getKey: (i: Item) => i.path,
      label: "Files",
      renderRow: (i: Item) => <span>{i.path}</span>,
      onRowClick: vi.fn(),
    };
    const { rerender } = render(<FileList<Item> items={list} {...props} />);
    screen.getByRole("button", { name: "dir/file-0001.ts" }).focus();
    rerender(<FileList<Item> items={list.filter((_, i) => i !== 1)} {...props} />);
    // The row that slid into its place takes focus, so Space can act on the next one.
    expect(screen.getByRole("button", { name: "dir/file-0002.ts" })).toHaveFocus();
  });

  it("keeps focus in the list when a keyboard-activated row action disables itself first", async () => {
    const list = items(4);
    const props = {
      getKey: (i: Item) => i.path,
      label: "Files",
      renderRow: (i: Item) => <span>{i.path}</span>,
      onRowClick: vi.fn(),
    };
    const actions =
      (busy: boolean) =>
      (i: Item, { tabIndex }: { tabIndex: 0 | -1 }) => (
        <button type="button" tabIndex={tabIndex} disabled={busy}>
          {`Stage ${i.path}`}
        </button>
      );
    const { rerender } = render(
      <FileList<Item> items={list} {...props} renderActions={actions(false)} />,
    );
    const stage = screen.getByRole("button", { name: "Stage dir/file-0001.ts" });
    stage.focus();
    // The action runs: write controls disable while it is busy, and the focused button
    // loses focus to nowhere (WebKit/Chromium blur a focused control that gets disabled).
    rerender(<FileList<Item> items={list} {...props} renderActions={actions(true)} />);
    fireEvent.focusOut(stage, { relatedTarget: null });
    stage.blur();
    await act(async () => {});
    // Then the row is staged and leaves the list.
    rerender(
      <FileList<Item>
        items={list.filter((_, i) => i !== 1)}
        {...props}
        renderActions={actions(false)}
      />,
    );
    expect(screen.getByRole("button", { name: "dir/file-0002.ts" })).toHaveFocus();
  });

  it("lets go of focus that moved elsewhere, so a later change in the list can't pull it back", async () => {
    const props = {
      getKey: (i: Item) => i.path,
      renderRow: (i: Item) => <span>{i.path}</span>,
      onRowClick: vi.fn(),
    };
    const actions =
      (verb: string, busy: boolean) =>
      (i: Item, { tabIndex }: { tabIndex: 0 | -1 }) => (
        <button type="button" tabIndex={tabIndex} disabled={busy}>
          {`${verb} ${i.path}`}
        </button>
      );
    // Unstaged and Staged, and a control elsewhere (a dialog's button).
    const Two = ({ a, b, busy }: { a: string[]; b: string[]; busy: boolean }) => (
      <>
        <FileList<Item>
          {...props}
          label="Unstaged"
          items={a.map((path) => ({ path }))}
          renderActions={actions("Discard", busy)}
        />
        <FileList<Item>
          {...props}
          label="Staged"
          items={b.map((path) => ({ path }))}
          renderActions={actions("Unstage", busy)}
        />
        <button type="button">Elsewhere</button>
      </>
    );
    const { rerender } = render(<Two a={["a0", "a1", "a2"]} b={["b0", "b1"]} busy={false} />);

    // Discard on a1: the button disables while busy (focus goes nowhere), then focus
    // moves elsewhere (the confirmation dialog) and a1 leaves the list.
    const discard = screen.getByRole("button", { name: "Discard a1" });
    discard.focus();
    rerender(<Two a={["a0", "a1", "a2"]} b={["b0", "b1"]} busy />);
    fireEvent.focusOut(discard, { relatedTarget: null });
    discard.blur();
    await act(async () => {});
    screen.getByRole("button", { name: "Elsewhere" }).focus();
    rerender(<Two a={["a0", "a2"]} b={["b0", "b1"]} busy={false} />);

    // Later, Unstage on b0: b0 moves from Staged to Unstaged.
    const unstage = screen.getByRole("button", { name: "Unstage b0" });
    unstage.focus();
    rerender(<Two a={["a0", "a2"]} b={["b0", "b1"]} busy />);
    fireEvent.focusOut(unstage, { relatedTarget: null });
    unstage.blur();
    await act(async () => {});
    rerender(<Two a={["a0", "a2", "b0"]} b={["b1"]} busy={false} />);

    // Focus stays in Staged, on the row that took b0's place.
    expect(screen.getByRole("button", { name: "b1" })).toHaveFocus();
  });
});
