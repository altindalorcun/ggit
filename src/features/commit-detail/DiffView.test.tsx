import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { Dialog } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { DiffLine } from "../../ipc/bindings/DiffLine";
import type { FileDiff } from "../../ipc/bindings/FileDiff";
import { getCommitDetail, getFileDiff } from "../../ipc/repo";
import { DiffView } from "./DiffView";

vi.mock("../../ipc/repo", () => ({ getCommitDetail: vi.fn(), getFileDiff: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const ID = "3f2a9c1e5b7d4a6f8e0c2b4d6f8a0c2e4b6d8f0a";

function line(
  kind: DiffLine["kind"],
  oldNo: number | null,
  newNo: number | null,
  text: string,
  highlights: [number, number][] = [],
): DiffLine {
  return { kind, oldNo, newNo, text, highlights };
}

const DIFF: FileDiff = {
  path: "src/greet.ts",
  binary: false,
  tooLarge: false,
  truncated: false,
  submodule: false,
  noNewlineAtEof: { old: false, new: false },
  hunks: [
    {
      header: "@@ -10,3 +10,3 @@ export function greet()",
      oldStart: 10,
      oldLines: 3,
      newStart: 10,
      newLines: 3,
      lines: [
        line("context", 10, 10, "const a = 1;"),
        // "🙂" is one char (Unicode scalar) but two UTF-16 code units.
        line("del", 11, null, "say('🙂 hello');", [[5, 10]]),
        line("add", null, 11, "say('🙂 howdy');", [[5, 10]]),
        line("context", 12, 12, "\treturn;"),
      ],
    },
  ],
};

/** The diff row whose line text contains `needle` (highlights split the text into runs). */
async function findRow(needle: string): Promise<HTMLElement> {
  const texts = await screen.findAllByTestId("text");
  const row = texts.find((el) => el.textContent?.includes(needle))?.closest("[data-kind]");
  if (!(row instanceof HTMLElement)) throw new Error(`no row with ${needle}`);
  return row;
}

function renderDiff(onClose = vi.fn()) {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <DiffView tab={TAB} commitId={ID} path={DIFF.path} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

const sizes = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
};

describe("DiffView", () => {
  beforeAll(async () => {
    await initI18n("en-US");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 900,
    });
  });

  afterAll(() => {
    for (const [key, descriptor] of Object.entries(sizes)) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
    }
  });

  beforeEach(() => {
    vi.mocked(getFileDiff).mockReset();
    vi.mocked(getFileDiff).mockResolvedValue(DIFF);
    vi.mocked(getCommitDetail).mockReset();
    vi.mocked(getCommitDetail).mockReturnValue(new Promise(() => {}));
  });

  it("DiffView renders line numbers and <mark> for highlight ranges", async () => {
    renderDiff();
    const del = await findRow("hello");
    const add = await findRow("howdy");
    expect(getFileDiff).toHaveBeenCalledWith("/r/a", ID, "src/greet.ts");

    expect(del).toHaveAttribute("data-kind", "del");
    expect(within(del).getByTestId("old-no")).toHaveTextContent("11");
    expect(within(del).getByTestId("new-no")).toHaveTextContent("");
    expect(within(add).getByTestId("old-no")).toHaveTextContent("");
    expect(within(add).getByTestId("new-no")).toHaveTextContent("11");

    // Char indices [5, 10) of "say('🙂 hello');" are "🙂 hel" (the emoji counts once).
    expect(del.querySelector("mark")).toHaveTextContent(/^🙂 hel$/);
    expect(add.querySelector("mark")).toHaveTextContent(/^🙂 how$/);
    expect(within(del).getByTestId("text")).toHaveTextContent("say('🙂 hello');");

    expect(screen.getByText("@@ -10,3 +10,3 @@ export function greet()")).toBeInTheDocument();
    expect(screen.getAllByTestId("old-no").map((n) => n.textContent)).toEqual([
      "10",
      "11",
      "",
      "12",
    ]);
  });

  it("shows the binary notice instead of hunks", async () => {
    vi.mocked(getFileDiff).mockResolvedValue({ ...DIFF, binary: true, hunks: [] });
    renderDiff();
    expect(await screen.findByText("Binary file not shown.")).toBeInTheDocument();
  });

  it("shows the too-large notice", async () => {
    vi.mocked(getFileDiff).mockResolvedValue({ ...DIFF, tooLarge: true, hunks: [] });
    renderDiff();
    expect(await screen.findByText("This file is too large to display.")).toBeInTheDocument();
  });

  it("shows the truncated notice after the hunks, tolerating short last hunks", async () => {
    const [hunk] = DIFF.hunks;
    if (!hunk) throw new Error("hunk");
    vi.mocked(getFileDiff).mockResolvedValue({
      ...DIFF,
      truncated: true,
      hunks: [{ ...hunk, oldLines: 500, newLines: 500 }],
    });
    renderDiff();
    expect(await screen.findByText(/This diff was truncated/)).toBeInTheDocument();
    expect(screen.getAllByTestId("old-no")).toHaveLength(4);
  });

  it("virtualizes diffs longer than 1,000 lines", async () => {
    const lines = Array.from({ length: 5000 }, (_, i) => line("add", null, i + 1, `line ${i + 1}`));
    vi.mocked(getFileDiff).mockResolvedValue({
      ...DIFF,
      hunks: [
        {
          header: "@@ -0,0 +1,5000 @@",
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 5000,
          lines,
        },
      ],
    });
    renderDiff();
    expect(await screen.findByText("line 1")).toBeInTheDocument();
    const rendered = screen.getAllByTestId("new-no").length;
    expect(rendered).toBeGreaterThan(10);
    expect(rendered).toBeLessThan(200);
    expect(screen.queryByText("line 4000")).not.toBeInTheDocument();
  });

  it("leaves room for the gap above later hunk headers when virtualized", async () => {
    const lines = (from: number) =>
      Array.from({ length: 600 }, (_, i) => line("add", null, from + i, `line ${from + i}`));
    const hunk = (from: number) => ({
      header: `@@ -0,0 +${from},600 @@`,
      oldStart: 0,
      oldLines: 0,
      newStart: from,
      newLines: 600,
      lines: lines(from),
    });
    vi.mocked(getFileDiff).mockResolvedValue({ ...DIFF, hunks: [hunk(1), hunk(1001)] });
    renderDiff();
    await screen.findByText("line 1");
    // 1,200 lines + 2 headers at 20px, plus the 8px gap above the second header.
    const content = screen.getByText("line 1").closest("[data-kind]")?.parentElement;
    expect(content).toHaveStyle({ height: `${1202 * 20 + 8}px` });
  });

  it("renders every line of a diff up to 1,000 lines", async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => line("add", null, i + 1, `line ${i + 1}`));
    vi.mocked(getFileDiff).mockResolvedValue({
      ...DIFF,
      hunks: [
        {
          header: "@@ -0,0 +1,1000 @@",
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 1000,
          lines,
        },
      ],
    });
    renderDiff();
    expect(await screen.findByText("line 1000")).toBeInTheDocument();
  });

  it("returns to the graph with the back button or Esc", async () => {
    const user = userEvent.setup();
    const onClose = renderDiff();
    await user.click(await screen.findByRole("button", { name: "Back to graph" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("leaves Esc to an open dialog", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <DiffView tab={TAB} commitId={ID} path={DIFF.path} onClose={onClose} />
        <Dialog open onOpenChange={onOpenChange} title="Confirm" />
      </QueryClientProvider>,
    );
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ignores Esc typed into editable fields and during IME composition", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <DiffView tab={TAB} commitId={ID} path={DIFF.path} onClose={onClose} />
        <input aria-label="Field" />
        <textarea aria-label="Notes" />
        <div contentEditable suppressContentEditableWarning data-testid="editor">
          text
        </div>
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("textbox", { name: "Field" }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("textbox", { name: "Notes" }));
    await user.keyboard("{Escape}");
    fireEvent.keyDown(screen.getByTestId("editor"), { key: "Escape" });
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows load errors inline with a retry", async () => {
    const user = userEvent.setup();
    vi.mocked(getFileDiff).mockRejectedValueOnce({ kind: "io", message: "disk on fire" });
    renderDiff();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't load the diff: disk on fire",
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await findRow("howdy")).toHaveAttribute("data-kind", "add");
  });
});
