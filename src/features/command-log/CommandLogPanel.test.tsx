import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initI18n } from "../../i18n";
import type { CommandLogEntry } from "../../ipc/bindings/CommandLogEntry";
import { CommandLogPanel } from "./CommandLogPanel";
import { useTabs } from "../../app/store/tabs";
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
    useCommandLog.setState({ entries: [], open: true, showAll: false });
    useTabs.setState({ tabs: [], activeId: null });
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

  it("quotes arguments and escapes hidden characters the way the Command Preview does", () => {
    useCommandLog.setState({
      entries: [
        entry({ args: ["--literal-pathspecs", "add", "--", "my file.txt", "evil‮txt.exe"] }),
      ],
    });
    render(<CommandLogPanel />);
    expect(
      screen.getByText("git --literal-pathspecs add -- 'my file.txt' $'evil\\u202etxt.exe'"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/‮/)).toBeNull();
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

  describe("per-repository filter", () => {
    const tab = (id: string, repoId: string | null, name: string) => ({
      id,
      repoId,
      path: `/p/${name}`,
      name,
    });
    beforeEach(() => {
      useTabs.setState({
        tabs: [tab("t1", "r1", "alpha"), tab("t2", "r2", "beta")],
        activeId: "t1",
      });
      useCommandLog.setState({
        entries: [
          entry({ id: 1, args: ["--version"], repoId: null }),
          entry({ id: 2, args: ["fetch"], repoId: "r1" }),
          entry({ id: 3, args: ["pull"], repoId: "r2" }),
        ],
      });
    });

    it("shows only the active repository's entries by default", () => {
      render(<CommandLogPanel />);
      expect(screen.getByText("git fetch")).toBeInTheDocument();
      expect(screen.queryByText("git pull")).not.toBeInTheDocument();
      expect(screen.queryByText("git --version")).not.toBeInTheDocument();
    });

    it("shows everything, with repository names, when All repositories is on", async () => {
      const user = userEvent.setup();
      render(<CommandLogPanel />);
      await user.click(screen.getByRole("checkbox", { name: "All repositories" }));
      expect(screen.getByText("git fetch")).toBeInTheDocument();
      expect(screen.getByText("git pull")).toBeInTheDocument();
      expect(screen.getByText("git --version")).toBeInTheDocument();
      expect(screen.getByText("alpha")).toBeInTheDocument();
      expect(screen.getByText("beta")).toBeInTheDocument();
    });

    it("shows a filtered empty state, with Clear still enabled, when the filter hides everything", () => {
      useCommandLog.setState({ entries: [entry({ id: 3, args: ["pull"], repoId: "r2" })] });
      render(<CommandLogPanel />);
      expect(screen.getByText(/No commands for this repository yet/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Clear" })).toBeEnabled();
    });

    it("falls back to the cwd basename for a repository without an open tab", async () => {
      const user = userEvent.setup();
      useCommandLog.setState({
        entries: [entry({ id: 4, args: ["gc"], repoId: "gone", cwd: "/work/gamma" })],
      });
      render(<CommandLogPanel />);
      await user.click(screen.getByRole("checkbox", { name: "All repositories" }));
      expect(screen.getByText("gamma")).toBeInTheDocument();
    });

    it("shows all entries when the active tab has no repository", () => {
      useTabs.setState({ activeId: null });
      render(<CommandLogPanel />);
      expect(screen.getByText("git pull")).toBeInTheDocument();
      expect(screen.getByText("git --version")).toBeInTheDocument();
    });
  });

  it("marks truncated stdout and stderr", async () => {
    const user = userEvent.setup();
    useCommandLog.setState({
      entries: [entry({ stdout: "o", stderr: "e", stdoutTruncated: true, stderrTruncated: false })],
    });
    render(<CommandLogPanel />);
    await user.click(screen.getByRole("button", { name: /git status/ }));
    expect(screen.getAllByText("truncated")).toHaveLength(1);
    expect(screen.getByText("truncated")).toHaveAttribute(
      "title",
      "Only the first part of the output was kept.",
    );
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
