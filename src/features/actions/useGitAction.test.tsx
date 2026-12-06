import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster, toast } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { ExecResult } from "../../ipc/bindings/ExecResult";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import { appInfo, reprobeGit } from "../../ipc/commands";
import { runPlan } from "../../ipc/repo";
import { resetGitReadiness } from "../git/useGitReady";
import { useSettings } from "../settings/store";
import { describeCommand, formatCommand, subcommand } from "./commandText";
import { GitActionHost } from "./GitActionHost";
import { presentPlan, useGitAction, useGitActionStore } from "./useGitAction";
import type { GitActionOutcome } from "./useGitAction";

vi.mock("../../ipc/repo", () => ({ runPlan: vi.fn() }));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const ready = {
  appVersion: "0.1.0",
  gitStatus: "ready",
  gitVersion: "2.47.0",
  platform: "macos",
} as const;

const stagePlan: OpPlanView = {
  planId: "p1",
  commands: [{ args: ["add", "--", "a.txt"], stdinPreview: null }],
  risky: null,
};

/** A write button wired the way the Changes panel will wire it. */
function Harness({ makePlan }: { makePlan: () => Promise<OpPlanView> }) {
  const { run, disabled } = useGitAction("/r/a");
  const [result, setResult] = useState("pending");
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          void run(makePlan).then((r: GitActionOutcome) => setResult(JSON.stringify(r)));
        }}
      >
        Stage a.txt
      </button>
      <output data-testid="result">{result}</output>
      <GitActionHost />
      <Toaster dismissLabel="Dismiss" />
    </>
  );
}

async function renderHarness(makePlan: () => Promise<OpPlanView> = async () => stagePlan) {
  const user = userEvent.setup();
  render(<Harness makePlan={makePlan} />);
  const button = screen.getByRole("button", { name: "Stage a.txt" });
  await waitFor(() => expect(button).toBeEnabled());
  return { user, button };
}

describe("useGitAction", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    useGitActionStore.setState({ pending: null, busy: false });
    vi.mocked(appInfo).mockResolvedValue(ready);
    vi.mocked(reprobeGit).mockResolvedValue(ready);
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 7 });
    localStorage.clear();
    useSettings.setState({ showCommandPreview: true });
  });

  afterEach(() => {
    act(() => toast.dismiss());
  });

  it("previews the exact command and runs the plan on Run", async () => {
    const { user, button } = await renderHarness();
    await user.click(button);

    const dialog = await screen.findByRole("dialog", { name: "Run this Git command?" });
    expect(within(dialog).getByText("git add -- a.txt")).toBeInTheDocument();
    const run = within(dialog).getByRole("button", { name: "Run" });
    expect(run).toHaveFocus();
    expect(runPlan).not.toHaveBeenCalled();

    await user.click(run);
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "p1"));
    expect(await screen.findByTestId("result")).toHaveTextContent('{"generation":7}');
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("resolves null and runs nothing when the preview is cancelled", async () => {
    const { user, button } = await renderHarness();
    await user.click(button);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByTestId("result")).toHaveTextContent("null");
    expect(runPlan).not.toHaveBeenCalled();
  });

  it("shows stdin in a collapsed section labelled as git's input", async () => {
    const { user, button } = await renderHarness(async () => ({
      planId: "c1",
      commands: [
        { args: ["commit", "--file=-", "-m", "two words"], stdinPreview: "Fix the thing\n" },
      ],
      risky: null,
    }));
    await user.click(button);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("git commit --file=- -m 'two words'")).toBeInTheDocument();
    const summary = within(dialog).getByText("Input passed to git (first 20 lines)");
    const details = summary.closest("details");
    expect(details).not.toHaveAttribute("open");
    await user.click(summary);
    expect(details).toHaveAttribute("open");
    expect(within(dialog).getByText("Fix the thing")).toBeInTheDocument();
  });

  it("disables Run while the plan executes, so it runs once", async () => {
    let finish: (r: ExecResult) => void = () => {};
    vi.mocked(runPlan).mockImplementation(
      () =>
        new Promise<ExecResult>((resolve) => {
          finish = resolve;
        }),
    );
    const { user, button } = await renderHarness();
    await user.click(button);
    const dialog = await screen.findByRole("dialog");
    const run = within(dialog).getByRole("button", { name: "Run" });
    await user.click(run);
    expect(run).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.click(run);
    expect(runPlan).toHaveBeenCalledTimes(1);
    act(() => finish({ generation: 2 }));
    expect(await screen.findByTestId("result")).toHaveTextContent('{"generation":2}');
  });

  it("“Don't show this again” turns the preview off", async () => {
    const { user, button } = await renderHarness();
    await user.click(button);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("checkbox", { name: "Don't show this again" }));
    await user.click(within(dialog).getByRole("button", { name: "Run" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledTimes(1));
    expect(useSettings.getState().showCommandPreview).toBe(false);
  });

  it("runs directly when the preview is off", async () => {
    useSettings.setState({ showCommandPreview: false });
    const { user, button } = await renderHarness();
    await user.click(button);
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "p1"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByTestId("result")).toHaveTextContent('{"generation":7}');
  });

  it("asks before a risky action even with the preview off", async () => {
    useSettings.setState({ showCommandPreview: false });
    const { user, button } = await renderHarness(async () => ({
      planId: "d1",
      commands: [
        { args: ["restore", "--worktree", "--", "a.txt", "b.txt"], stdinPreview: null },
        { args: ["clean", "-f", "-q", "--", "new.txt"], stdinPreview: null },
      ],
      risky: { kind: "discardChanges", revert: ["a.txt", "b.txt"], delete: ["new.txt"] },
    }));
    await user.click(button);

    const dialog = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    expect(dialog).toHaveTextContent("These files will be permanently deleted: new.txt");
    expect(dialog).toHaveTextContent("Changes in these files will be lost: a.txt, b.txt");
    expect(dialog).toHaveTextContent("git restore --worktree -- a.txt b.txt");
    expect(dialog).toHaveTextContent("git clean -f -q -- new.txt");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(runPlan).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "d1"));
  });

  it("keeps a 5,000-file discard readable: 10 names, collapsed commands, git clean shown", async () => {
    useSettings.setState({ showCommandPreview: false });
    const names = (prefix: string, from: number, n: number) =>
      Array.from({ length: n }, (_, i) => `${prefix}${from + i}.txt`);
    // 2,500 reverted and 2,500 deleted files, each in 5 chunked commands of 500 paths.
    const chunks = (sub: string[], prefix: string) =>
      [0, 1, 2, 3, 4].map((c) => ({
        args: ["--literal-pathspecs", ...sub, "--", ...names(prefix, c * 500, 500)],
        stdinPreview: null,
      }));
    const commands = [
      ...chunks(["restore", "--worktree"], "r"),
      ...chunks(["clean", "-f", "-q"], "d"),
    ];
    const { user, button } = await renderHarness(async () => ({
      planId: "big",
      commands,
      risky: {
        kind: "discardChanges",
        revert: names("r", 0, 2500),
        delete: names("d", 0, 2500),
      },
    }));
    await user.click(button);

    const dialog = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    const first10 = (prefix: string) => names(prefix, 0, 10).join(", ");
    expect(dialog).toHaveAccessibleDescription(
      `These files will be permanently deleted: ${first10("d")} and 2490 more files. ` +
        `Changes in these files will be lost: ${first10("r")} and 2490 more files.`,
    );
    // The first command and the head of the first `git clean`, never every path.
    const list = within(dialog).getByRole("list", { name: "Commands" });
    expect(list).toHaveTextContent(`git --literal-pathspecs restore --worktree -- r0.txt`);
    expect(list).toHaveTextContent(`git --literal-pathspecs clean -f -q -- d0.txt`);
    expect(list.textContent).toContain("d49.txt");
    expect(list.textContent).not.toContain("r50.txt");
    expect(list.textContent).not.toContain("d50.txt");
    expect(dialog.textContent).not.toContain("r2499.txt");
    expect(within(dialog).getByText("+4900 more paths in 10 commands")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await user.click(within(dialog).getByRole("button", { name: "Copy all commands" }));
    expect(writeText).toHaveBeenCalledWith(commands.map((c) => formatCommand(c.args)).join("\n"));
    writeText.mockRestore();
    expect(runPlan).not.toHaveBeenCalled();
  });

  it("states the lines a hunk discard loses, and cancels to null", async () => {
    const { user, button } = await renderHarness(async () => ({
      planId: "h1",
      commands: [{ args: ["apply", "--reverse", "-"], stdinPreview: "@@ -1 +1 @@\n" }],
      risky: { kind: "discardHunk", path: "src/a.ts", lines: 3 },
    }));
    await user.click(button);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("3 lines in src/a.ts will be lost.");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByTestId("result")).toHaveTextContent("null");
    expect(runPlan).not.toHaveBeenCalled();
  });

  it("translates identityMissing and keeps git's message under Details", async () => {
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(runPlan).mockRejectedValue({
      kind: "identityMissing",
      message: "Author identity unknown\n*** Please tell me who you are.",
    });
    const { user, button } = await renderHarness();
    await user.click(button);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Git doesn't know who you are yet. Set user.name and user.email in your Git configuration, then try again.",
    );
    expect(screen.queryByText(/Author identity unknown/)).not.toBeVisible();
    await user.click(within(alert).getByRole("button", { name: "Details" }));
    expect(within(alert).getByText(/Author identity unknown/)).toBeVisible();
    expect(await screen.findByTestId("result")).toHaveTextContent("null");
  });

  it("spells out hidden characters in git's words under Details, keeping its lines", async () => {
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(runPlan).mockRejectedValue({
      kind: "git",
      message: "error: pathspec 'fe\u202etxt.exe' did not match\n\thint: a\u200bb",
    });
    const { user, button } = await renderHarness();
    await user.click(button);
    const alert = await screen.findByRole("alert");
    await user.click(within(alert).getByRole("button", { name: "Details" }));
    const text = within(alert).getByText(/pathspec/);
    expect(text.textContent).toBe(
      "error: pathspec 'fe\\u202etxt.exe' did not match\n\thint: a\\u200bb",
    );
    expect(text.textContent).not.toMatch(/[\u202e\u200b]/);
  });

  it("explains an expired plan", async () => {
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(runPlan).mockRejectedValue({ kind: "planExpired", message: "plan p1 expired" });
    const { user, button } = await renderHarness();
    await user.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This action is out of date. Please try again.",
    );
  });

  it("toasts a planning failure and never runs", async () => {
    const { user, button } = await renderHarness(async () => {
      throw { kind: "invalidPath", message: "path escapes the repository" };
    });
    await user.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("ggit can't change this path.");
    expect(runPlan).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("is disabled and runs nothing while git is missing", async () => {
    vi.mocked(appInfo).mockResolvedValue({ ...ready, gitStatus: "missing", gitVersion: null });
    const makePlan = vi.fn(async () => stagePlan);
    render(<Harness makePlan={makePlan} />);
    const button = screen.getByRole("button", { name: "Stage a.txt" });
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    expect(button).toBeDisabled();
    expect(makePlan).not.toHaveBeenCalled();
  });
});

describe("useGitAction outcomes", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    useGitActionStore.setState({ pending: null, busy: false });
    vi.mocked(appInfo).mockResolvedValue(ready);
    vi.mocked(runPlan).mockReset();
    useSettings.setState({ showCommandPreview: true });
  });

  it("answers “busy”, not null, while another action is in flight", async () => {
    render(<GitActionHost />);
    const { result } = renderHook(() => useGitAction("/r/a"));
    await waitFor(() => expect(result.current.disabled).toBe(false));

    let first: Promise<unknown> = Promise.resolve();
    act(() => {
      first = result.current.run(async () => stagePlan);
    });
    await screen.findByRole("dialog");
    expect(result.current.disabled).toBe(true);
    const makePlan = vi.fn(async () => stagePlan);
    await expect(result.current.run(makePlan)).resolves.toBe("busy");
    expect(makePlan).not.toHaveBeenCalled();

    await userEvent.setup().click(screen.getByRole("button", { name: "Cancel" }));
    await expect(first).resolves.toBeNull();
  });

  it("lets onError handle a failure: no toast when it returns true, still null", async () => {
    useSettings.setState({ showCommandPreview: false });
    const failure = { kind: "identityMissing", message: "Author identity unknown" };
    vi.mocked(runPlan).mockRejectedValue(failure);
    render(<Toaster dismissLabel="Dismiss" />);
    const { result } = renderHook(() => useGitAction("/r/a"));
    await waitFor(() => expect(result.current.disabled).toBe(false));

    const handled = vi.fn(() => true);
    await act(async () => {
      await expect(
        result.current.run(async () => stagePlan, { onError: handled }),
      ).resolves.toBeNull();
    });
    expect(handled).toHaveBeenCalledWith(failure);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const declined = vi.fn(() => false);
    await act(async () => {
      await expect(
        result.current.run(
          async () => {
            throw { kind: "invalidPath", message: "outside" };
          },
          { onError: declined },
        ),
      ).resolves.toBeNull();
    });
    expect(declined).toHaveBeenCalledWith({ kind: "invalidPath", message: "outside" });
    expect(await screen.findByRole("alert")).toHaveTextContent("ggit can't change this path.");
    act(() => toast.dismiss());
  });

  it("a run that settles late closes its own dialog only, never a newer one", async () => {
    const plan = (planId: string): OpPlanView => ({ ...stagePlan, planId });
    let settle: (r: ExecResult) => void = () => {};
    vi.mocked(runPlan).mockImplementationOnce(
      () =>
        new Promise<ExecResult>((resolve) => {
          settle = resolve;
        }),
    );
    // Run the first action's plan, then let a newer one take the dialog before it settles.
    const first = presentPlan(plan("old"), () => runPlan("/r/a", "old"));
    act(() => void useGitActionStore.getState().pending?.run());
    const newer = presentPlan(plan("new"), async () => null);
    const pending = useGitActionStore.getState().pending;
    expect(pending?.plan.planId).toBe("new");
    await act(async () => settle({ generation: 1 }));
    await expect(first).resolves.toEqual({ generation: 1 });
    expect(useGitActionStore.getState().pending).toBe(pending);
    act(() => pending?.cancel());
    await expect(newer).resolves.toBeNull();
    expect(useGitActionStore.getState().pending).toBeNull();
  });

  it("answers “unavailable” while git isn't ready or there is no repository", async () => {
    vi.mocked(appInfo).mockResolvedValue({ ...ready, gitStatus: "missing", gitVersion: null });
    const makePlan = vi.fn(async () => stagePlan);
    const { result } = renderHook(() => useGitAction("/r/a"));
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    await expect(result.current.run(makePlan)).resolves.toBe("unavailable");

    const none = renderHook(() => useGitAction(null));
    await expect(none.result.current.run(makePlan)).resolves.toBe("unavailable");
    expect(makePlan).not.toHaveBeenCalled();
  });
});

describe("command text", () => {
  it("prefixes git and quotes only arguments that need it", () => {
    expect(formatCommand(["add", "--", "a.txt"])).toBe("git add -- a.txt");
    expect(formatCommand(["add", "--", "my file.txt", "it's", "$HOME", ""])).toBe(
      "git add -- 'my file.txt' 'it'\\''s' '$HOME' ''",
    );
    expect(formatCommand(["-c", "i18n.commitEncoding=UTF-8", "commit", "--file=-"])).toBe(
      "git -c i18n.commitEncoding=UTF-8 commit --file=-",
    );
  });

  it("shows control and invisible characters escaped, never raw", () => {
    expect(formatCommand(["add", "--", "a\x1b[31mb.txt"])).toBe("git add -- $'a\\x1b[31mb.txt'");
    expect(formatCommand(["add", "--", "evil\u202Etxt.exe"])).toBe(
      "git add -- $'evil\\u202etxt.exe'",
    );
    expect(formatCommand(["add", "--", "zero\u200Bwidth", "it's\n"])).toBe(
      "git add -- $'zero\\u200bwidth' $'it\\'s\\n'",
    );
    expect(formatCommand(["add", "--", "isolate\u2066x"])).toBe("git add -- $'isolate\\u2066x'");
  });

  it("finds the subcommand past global options", () => {
    expect(subcommand(["--literal-pathspecs", "clean", "-f", "-q", "--", "a"])).toBe("clean");
    expect(subcommand(["-c", "i18n.commitEncoding=UTF-8", "commit", "--file=-"])).toBe("commit");
    expect(subcommand(["-C", "dir", "add", "--", "clean"])).toBe("add");
    expect(subcommand(["--", "clean"])).toBeUndefined();
  });

  it("describes write controls with static commands", () => {
    expect(describeCommand("stage")).toBe("git add -- <file>");
    expect(describeCommand("unstage")).toBe("git restore --staged -- <file>");
    expect(describeCommand("discard")).toBe("git restore --worktree -- <file>");
    expect(describeCommand("commit")).toBe("git commit --file=-");
  });
});
