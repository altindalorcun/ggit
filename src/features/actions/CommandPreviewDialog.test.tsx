import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { initI18n } from "../../i18n";
import type { CommandView } from "../../ipc/bindings/CommandView";
import { formatCommand } from "./commandText";
import { CommandPreviewDialog } from "./CommandPreviewDialog";

function stage(paths: string[]): CommandView {
  return { args: ["--literal-pathspecs", "add", "--", ...paths], stdinPreview: null };
}

function paths(from: number, n: number): string[] {
  return Array.from({ length: n }, (_, i) => `f${from + i}.txt`);
}

function show(commands: CommandView[]) {
  render(
    <CommandPreviewDialog
      open
      commands={commands}
      running={false}
      onRun={() => {}}
      onCancel={() => {}}
    />,
  );
}

describe("CommandPreviewDialog long path lists", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  afterEach(() => vi.restoreAllMocks());

  it("shows every command unchanged at the threshold", () => {
    show([stage(paths(0, 50))]);
    expect(screen.getByRole("list", { name: "Commands" }).textContent).toBe(
      formatCommand(stage(paths(0, 50)).args),
    );
    expect(screen.queryByText(/more paths/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy all commands" })).toBeNull();
  });

  it("collapses at 51 paths and copies the full text", async () => {
    const user = userEvent.setup();
    const command = stage(paths(0, 51));
    show([command]);
    const list = screen.getByRole("list", { name: "Commands" });
    expect(within(list).getByText(/f49\.txt/)).toBeTruthy();
    expect(list.textContent).not.toContain("f50.txt");
    expect(screen.getByText("+1 more path")).toBeTruthy();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await user.click(screen.getByRole("button", { name: "Copy all commands" }));
    expect(writeText).toHaveBeenCalledWith(formatCommand(command.args));
  });

  it("collapses a plan of more than 3 commands and counts hidden paths and commands", async () => {
    const user = userEvent.setup();
    const commands = [0, 1, 2, 3].map((i) => stage(paths(i * 10, 10)));
    show(commands);
    expect(screen.getByText("+30 more paths in 4 commands")).toBeTruthy();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await user.click(screen.getByRole("button", { name: "Copy all commands" }));
    expect(writeText).toHaveBeenCalledWith(commands.map((c) => formatCommand(c.args)).join("\n"));
  });

  it("does not collapse three short commands", () => {
    show([0, 1, 2].map((i) => stage(paths(i * 10, 10))));
    expect(screen.queryByText(/more path/)).toBeNull();
  });
});
