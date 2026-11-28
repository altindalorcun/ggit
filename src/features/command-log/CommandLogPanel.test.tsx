import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initI18n } from "../../i18n";
import type { CommandLogEntry } from "../../ipc/bindings/CommandLogEntry";
import { CommandLogPanel } from "./CommandLogPanel";
import { useCommandLog } from "./store";

function entry(overrides: Partial<CommandLogEntry>): CommandLogEntry {
  return {
    id: 1,
    cwd: "/repo",
    args: ["status"],
    startedAtMs: 0,
    durationMs: 12,
    exitCode: 0,
    stdout: "",
    stderr: "",
    repoId: null,
    stdoutTruncated: false,
    stderrTruncated: false,
    ...overrides,
  };
}

describe("CommandLogPanel", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    useCommandLog.setState({ entries: [], open: true });
  });

  it("renders the command and a failed badge for a non-zero exit code", () => {
    useCommandLog.setState({ entries: [entry({ args: ["log"], exitCode: 128 })] });
    render(<CommandLogPanel />);
    expect(screen.getByText("git log")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
  });

  it("renders a succeeded badge for exit code 0", () => {
    useCommandLog.setState({ entries: [entry({ args: ["status", "--porcelain"] })] });
    render(<CommandLogPanel />);
    expect(screen.getByText("git status --porcelain")).toBeInTheDocument();
    expect(screen.getByText("Succeeded")).toBeInTheDocument();
  });

  it("treats a spawn failure (exitCode null) as failed", () => {
    useCommandLog.setState({ entries: [entry({ args: ["fetch"], exitCode: null })] });
    render(<CommandLogPanel />);
    expect(screen.getByText("Failed")).toBeInTheDocument();
  });

  it("shows the empty state with no entries", () => {
    render(<CommandLogPanel />);
    expect(screen.getByText("No commands have run yet.")).toBeInTheDocument();
  });

  it("lists rows oldest first, newest at the bottom", () => {
    useCommandLog.setState({
      entries: [entry({ id: 1, args: ["fetch"] }), entry({ id: 2, args: ["pull"] })],
    });
    render(<CommandLogPanel />);
    const items = screen.getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("git fetch");
    expect(items[1]).toHaveTextContent("git pull");
  });

  it("expands a row to show stdout and stderr in monospace", async () => {
    const user = userEvent.setup();
    useCommandLog.setState({
      entries: [entry({ args: ["push"], exitCode: 1, stdout: "out-text", stderr: "err-text" })],
    });
    render(<CommandLogPanel />);
    const row = screen.getByRole("button", { name: /git push/ });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("err-text")).not.toBeInTheDocument();

    await user.click(row);

    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("out-text").tagName).toBe("PRE");
    expect(screen.getByText("err-text").tagName).toBe("PRE");
  });

  it("clears entries with the Clear button", async () => {
    const user = userEvent.setup();
    useCommandLog.setState({ entries: [entry({})] });
    render(<CommandLogPanel />);
    const panel = screen.getByRole("region", { name: "Command Log" });
    await user.click(within(panel).getByRole("button", { name: "Clear" }));
    expect(useCommandLog.getState().entries).toEqual([]);
  });

  describe("auto-scroll", () => {
    afterEach(() => vi.restoreAllMocks());

    it("follows new output again after Clear", () => {
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
      useCommandLog.setState({ entries: [entry({ id: 1 })] });
      render(<CommandLogPanel />);

      // The user scrolls away from the bottom: no longer sticking.
      const list = screen.getByRole("list", { name: "Commands" });
      list.scrollTop = 0;
      fireEvent.scroll(list);

      act(() => useCommandLog.getState().clear());
      act(() => useCommandLog.getState().append(entry({ id: 2 })));

      const next = screen.getByRole("list", { name: "Commands" });
      expect(next.scrollTop).toBe(1000);
    });
  });
});
