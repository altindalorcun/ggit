import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { isMac } from "../../design/platform";
import { Toaster, toast } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { HeadState } from "../../ipc/bindings/HeadState";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import type { WorkingStatus } from "../../ipc/bindings/WorkingStatus";
import { getCommitDetail, getRefs, getStatus, planCommit, runPlan } from "../../ipc/repo";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { WIP, useSelection } from "../graph/selection";
import { useSettings } from "../settings/store";
import { useCommitDraft } from "./commitDraft";
import { CommitComposer } from "./CommitComposer";
import { statusKey } from "./useStatus";

vi.mock("../../ipc/repo", () => ({
  getRefs: vi.fn(),
  getStatus: vi.fn(),
  getCommitDetail: vi.fn(),
  planCommit: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));
vi.mock("../../design/platform", () => ({ isMac: vi.fn(() => true) }));

const REPO = "/r/a";
const TAB = "tab:/r/a";
const OLD_HEAD = "a".repeat(40);
const NEW_HEAD = "b1c2d3e4f5".padEnd(40, "0");

const refs = (head: HeadState): RefsSnapshot => ({
  head,
  local: [],
  remotes: [],
  tags: [],
  stashes: [],
  operation: "none",
  conflictedCount: 0,
});

const status = (dirty: boolean): WorkingStatus => ({
  head: { kind: "branch", name: "main", target: NEW_HEAD },
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: dirty ? [{ path: "src/left.ts", oldPath: null, kind: "modified" }] : [],
  untracked: [],
  conflicted: [],
  needsIndexRefresh: false,
  isClean: !dirty,
});

/** HEAD's commit detail by id, as `getCommitDetail` would return it. */
const detailOf = (id: string, message: string) => ({
  id,
  parents: [],
  message,
  authorName: "A",
  authorEmail: "a@example.com",
  authorTime: 0,
  committerName: "A",
  committerEmail: "a@example.com",
  committerTime: 0,
  files: [],
});

const MESSAGES: Record<string, string> = {
  [OLD_HEAD]: "Previous summary\n\nPrevious body\n",
  [NEW_HEAD]: "Newer summary\n\nNewer body\n",
};

const commitPlan: OpPlanView = {
  planId: "c1",
  commands: [
    {
      args: ["-c", "i18n.commitEncoding=UTF-8", "commit", "--cleanup=whitespace", "--file=-"],
      stdinPreview: "msg\n",
    },
  ],
  risky: null,
};

function renderComposer(stagedCount = 2) {
  const client = createQueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <CommitComposer repoId={REPO} tabId={TAB} stagedCount={stagedCount} />
      <GitActionHost />
      <Toaster dismissLabel="Dismiss" />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), view, client };
}

const summary = () => screen.getByRole("textbox", { name: "Summary" });
const description = () => screen.getByRole("textbox", { name: "Description" });
const amend = () => screen.getByRole("checkbox", { name: "Amend last commit" });
const commitButton = () => screen.getByRole("button", { name: /^(Commit|Amend Commit)$/ });

/** Waits until git is ready and HEAD is known (the amend toggle depends on it). */
async function settled() {
  await waitFor(() => expect(getRefs).toHaveBeenCalled());
  await waitFor(() => expect(appInfo).toHaveBeenCalled());
}

describe("CommitComposer", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: false });
    useCommitDraft.setState({ drafts: {} });
    useSelection.setState({ selectedByTab: {} });
    vi.mocked(isMac).mockReturnValue(true);
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue(refs({ kind: "branch", name: "main", target: OLD_HEAD }));
    vi.mocked(getCommitDetail).mockReset();
    vi.mocked(planCommit).mockReset();
    vi.mocked(planCommit).mockResolvedValue(commitPlan);
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 3 });
    vi.mocked(getStatus).mockReset();
    vi.mocked(getStatus).mockResolvedValue(status(false));
  });

  afterEach(() => {
    act(() => toast.dismiss());
  });

  it("disables Commit without a summary, and with nothing staged unless amending", async () => {
    const { user, view } = renderComposer(2);
    await settled();
    expect(commitButton()).toBeDisabled();

    await user.type(summary(), "   ");
    expect(commitButton()).toBeDisabled();
    await user.clear(summary());
    await user.type(summary(), "Fix the parser");
    await waitFor(() => expect(commitButton()).toBeEnabled());

    view.unmount();
    renderComposer(0);
    await settled();
    expect(summary()).toHaveValue("Fix the parser");
    expect(commitButton()).toBeDisabled();

    vi.mocked(getCommitDetail).mockResolvedValue({
      id: OLD_HEAD,
      parents: [],
      message: "Previous\n",
      authorName: "A",
      authorEmail: "a@example.com",
      authorTime: 0,
      committerName: "A",
      committerEmail: "a@example.com",
      committerTime: 0,
      files: [],
    });
    await waitFor(() => expect(amend()).toBeEnabled());
    await user.click(amend());
    await waitFor(() => expect(commitButton()).toHaveAccessibleName("Amend Commit"));
    expect(commitButton()).toBeEnabled();
  });

  it("disables amend on an unborn HEAD", async () => {
    vi.mocked(getRefs).mockResolvedValue(refs({ kind: "unborn", name: "main" }));
    renderComposer(1);
    await settled();
    expect(amend()).toBeDisabled();
  });

  it("disables Commit while git isn't ready", async () => {
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "missing",
      gitVersion: null,
      platform: "macos",
    });
    const { user } = renderComposer(1);
    await settled();
    await user.type(summary(), "Fix");
    expect(commitButton()).toBeDisabled();
  });

  it("assembles summary and description into one message", async () => {
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix the parser");
    await user.click(description());
    await user.paste("It choked on tabs.\n\nCloses #4");
    await user.click(commitButton());
    await waitFor(() =>
      expect(planCommit).toHaveBeenCalledWith(
        REPO,
        "Fix the parser\n\nIt choked on tabs.\n\nCloses #4",
        false,
      ),
    );
  });

  it("sends the summary alone without a description", async () => {
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix the parser");
    await user.click(commitButton());
    await waitFor(() => expect(planCommit).toHaveBeenCalledWith(REPO, "Fix the parser", false));
  });

  it("commits with ⌘Enter on macOS, from either field", async () => {
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix");
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(planCommit).not.toHaveBeenCalled();
    await user.click(description());
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    await waitFor(() => expect(planCommit).toHaveBeenCalledWith(REPO, "Fix", false));
    expect(description()).toHaveValue("");
  });

  it("commits with Ctrl+Enter elsewhere", async () => {
    vi.mocked(isMac).mockReturnValue(false);
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix");
    await user.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() => expect(planCommit).toHaveBeenCalledWith(REPO, "Fix", false));
  });

  it("does nothing on ⌘Enter while Commit is disabled", async () => {
    const { user } = renderComposer(0);
    await settled();
    await user.type(summary(), "Fix");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(planCommit).not.toHaveBeenCalled();
  });

  it("shows the shortcut and command in the Commit tooltip", async () => {
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix");
    act(() => commitButton().focus());
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("⌘↩");
    expect(tooltip).toHaveTextContent("git commit --file=-");
  });

  it("prefills HEAD's message on amend and restores the draft when turned off", async () => {
    vi.mocked(getCommitDetail).mockResolvedValue({
      id: OLD_HEAD,
      parents: [],
      message: "Previous summary\n\nPrevious body\n",
      authorName: "A",
      authorEmail: "a@example.com",
      authorTime: 0,
      committerName: "A",
      committerEmail: "a@example.com",
      committerTime: 0,
      files: [],
    });
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "My draft");
    await user.type(description(), "draft notes");

    await waitFor(() => expect(amend()).toBeEnabled());
    await user.click(amend());
    await waitFor(() => expect(summary()).toHaveValue("Previous summary"));
    expect(getCommitDetail).toHaveBeenCalledWith(REPO, OLD_HEAD);
    expect(description()).toHaveValue("Previous body");
    expect(amend()).toBeChecked();

    await user.type(summary(), " (reworded)");
    await user.click(commitButton());
    await waitFor(() =>
      expect(planCommit).toHaveBeenCalledWith(
        REPO,
        "Previous summary (reworded)\n\nPrevious body",
        true,
      ),
    );
  });

  it("sends HEAD's message unchanged when an amend leaves the prefill as it was", async () => {
    // A first paragraph of several lines shows joined in the one-line summary field.
    const original = "Fix bug\n- a\n- b\n\nWhy it broke.\n";
    vi.mocked(getCommitDetail).mockResolvedValue(detailOf(OLD_HEAD, original));
    const { user } = renderComposer(0);
    await settled();
    await waitFor(() => expect(amend()).toBeEnabled());
    await user.click(amend());
    await waitFor(() => expect(summary()).toHaveValue("Fix bug - a - b"));
    expect(description()).toHaveValue("Why it broke.");

    await user.click(commitButton());
    await waitFor(() => expect(planCommit).toHaveBeenCalledWith(REPO, original, true));
  });

  it("restores the saved draft when amend is turned off", async () => {
    vi.mocked(getCommitDetail).mockResolvedValue({
      id: OLD_HEAD,
      parents: [],
      message: "Previous summary\n",
      authorName: "A",
      authorEmail: "a@example.com",
      authorTime: 0,
      committerName: "A",
      committerEmail: "a@example.com",
      committerTime: 0,
      files: [],
    });
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "My draft");
    await user.type(description(), "draft notes");
    await waitFor(() => expect(amend()).toBeEnabled());

    await user.click(amend());
    await waitFor(() => expect(summary()).toHaveValue("Previous summary"));
    expect(description()).toHaveValue("");
    await user.click(amend());
    expect(amend()).not.toBeChecked();
    expect(summary()).toHaveValue("My draft");
    expect(description()).toHaveValue("draft notes");
  });

  it("colors the counter after 50 characters and turns it danger after 72", async () => {
    const { user } = renderComposer();
    await settled();
    const counter = () => screen.getByTestId("summary-counter");
    await user.click(summary());
    await user.paste("x".repeat(50));
    expect(counter()).toHaveTextContent("50");
    expect(counter()).not.toHaveAttribute("data-tone");
    expect(counter().querySelector("svg")).toBeNull();
    expect(summary()).toHaveAccessibleDescription("50 characters");
    await user.paste("x");
    expect(counter()).toHaveAttribute("data-tone", "warning");
    expect(counter().querySelector("svg.lucide-circle-alert")).not.toBeNull();
    expect(summary()).toHaveAccessibleDescription("51 characters, over the recommended 50");
    await user.paste("x".repeat(21));
    expect(counter()).toHaveTextContent("72");
    expect(counter()).toHaveAttribute("data-tone", "warning");
    await user.paste("x");
    expect(counter()).toHaveAttribute("data-tone", "danger");
    // A second, distinct shape: the tiers never rely on colour alone
    expect(counter().querySelector("svg.lucide-triangle-alert")).not.toBeNull();
    expect(summary()).toHaveAccessibleDescription("73 characters, over 72; Git tools may wrap it");
  });

  it("on success with a clean tree clears the draft, toasts the new commit and selects it", async () => {
    useSelection.getState().select(TAB, WIP);
    const { user, client } = renderComposer();
    await settled();
    // A stale pre-commit cache must not decide: only status read after the commit does
    client.setQueryData(statusKey(REPO), status(true));
    await user.type(summary(), "Fix the parser");
    await user.type(description(), "Body");
    vi.mocked(getRefs).mockResolvedValue(refs({ kind: "branch", name: "main", target: NEW_HEAD }));
    await user.click(commitButton());

    expect(await screen.findByText("Committed b1c2d3e")).toBeInTheDocument();
    await waitFor(() => expect(useSelection.getState().selectedByTab[TAB]).toBe(NEW_HEAD));
    expect(getStatus).toHaveBeenCalled();
    expect(vi.mocked(getStatus).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(runPlan).mock.invocationCallOrder[0] ?? Infinity,
    );
    expect(summary()).toHaveValue("");
    expect(description()).toHaveValue("");
    expect(useCommitDraft.getState().drafts[REPO]).toBeUndefined();
  });

  it("keeps the Changes panel selected when changes remain after the commit", async () => {
    useSelection.getState().select(TAB, WIP);
    const { user, client } = renderComposer();
    await settled();
    client.setQueryData(statusKey(REPO), status(false));
    await user.type(summary(), "Commit part of it");
    vi.mocked(getRefs).mockResolvedValue(refs({ kind: "branch", name: "main", target: NEW_HEAD }));
    vi.mocked(getStatus).mockResolvedValue(status(true));
    await user.click(commitButton());

    expect(await screen.findByText("Committed b1c2d3e")).toBeInTheDocument();
    await waitFor(() => expect(getStatus).toHaveBeenCalled());
    expect(useSelection.getState().selectedByTab[TAB]).toBe(WIP);
    expect(summary()).toHaveValue("");
  });

  it("follows HEAD when it moves while amending with an unedited message", async () => {
    vi.mocked(getCommitDetail).mockImplementation(async (_id, commitId) =>
      detailOf(commitId, MESSAGES[commitId] ?? ""),
    );
    const { user, client } = renderComposer();
    await settled();
    await waitFor(() => expect(amend()).toBeEnabled());
    await user.click(amend());
    await waitFor(() => expect(summary()).toHaveValue("Previous summary"));

    act(() => {
      client.setQueryData(["refs", REPO], refs({ kind: "branch", name: "main", target: NEW_HEAD }));
    });
    await waitFor(() => expect(summary()).toHaveValue("Newer summary"));
    expect(description()).toHaveValue("Newer body");
    expect(screen.queryByText(/HEAD moved to/)).not.toBeInTheDocument();
  });

  it("keeps an edited amend message when HEAD moves, and says which commit it rewrites", async () => {
    vi.mocked(getCommitDetail).mockImplementation(async (_id, commitId) =>
      detailOf(commitId, MESSAGES[commitId] ?? ""),
    );
    const { user, client } = renderComposer();
    await settled();
    await waitFor(() => expect(amend()).toBeEnabled());
    await user.click(amend());
    await waitFor(() => expect(summary()).toHaveValue("Previous summary"));
    await user.type(summary(), " (reworded)");

    act(() => {
      client.setQueryData(["refs", REPO], refs({ kind: "branch", name: "main", target: NEW_HEAD }));
    });
    expect(
      await screen.findByText("HEAD moved to b1c2d3e. Amend will rewrite that commit."),
    ).toBeInTheDocument();
    expect(summary()).toHaveValue("Previous summary (reworded)");
    expect(description()).toHaveValue("Previous body");
    expect(getCommitDetail).not.toHaveBeenCalledWith(REPO, NEW_HEAD);

    await user.click(amend());
    expect(screen.queryByText(/HEAD moved to/)).not.toBeInTheDocument();
  });

  it("prefills from the current HEAD when HEAD moves while the prefill loads", async () => {
    let resolveOld: (d: ReturnType<typeof detailOf>) => void = () => {};
    vi.mocked(getCommitDetail).mockImplementation((_id, commitId) =>
      commitId === OLD_HEAD
        ? new Promise((resolve) => {
            resolveOld = resolve;
          })
        : Promise.resolve(detailOf(commitId, MESSAGES[commitId] ?? "")),
    );
    const { user, client } = renderComposer();
    await settled();
    await user.type(summary(), "My draft");
    await waitFor(() => expect(amend()).toBeEnabled());
    await user.click(amend());
    await waitFor(() => expect(getCommitDetail).toHaveBeenCalledWith(REPO, OLD_HEAD));

    act(() => {
      client.setQueryData(["refs", REPO], refs({ kind: "branch", name: "main", target: NEW_HEAD }));
    });
    await waitFor(() => expect(summary()).toHaveValue("Newer summary"));
    await act(async () => resolveOld(detailOf(OLD_HEAD, MESSAGES[OLD_HEAD] ?? "")));
    expect(summary()).toHaveValue("Newer summary");
    expect(description()).toHaveValue("Newer body");

    await user.click(amend());
    expect(summary()).toHaveValue("My draft");
  });

  it("a refused second commit leaves the first one's loading state alone", async () => {
    let finish: (r: { generation: number }) => void = () => {};
    vi.mocked(runPlan).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix");
    await waitFor(() => expect(amend()).toBeEnabled());
    // Two presses within one render: the second sees the same, stale props
    act(() => {
      fireEvent.keyDown(summary(), { key: "Enter", metaKey: true });
      fireEvent.keyDown(summary(), { key: "Enter", metaKey: true });
    });
    await waitFor(() => expect(runPlan).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(amend()).toBeDisabled();
    expect(commitButton()).toHaveAttribute("aria-busy", "true");
    await act(async () => finish({ generation: 3 }));
    expect(planCommit).toHaveBeenCalledTimes(1);
  });

  it("does not take over a selection the user changed while the commit ran", async () => {
    let finish: (r: { generation: number }) => void = () => {};
    vi.mocked(runPlan).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    useSelection.getState().select(TAB, WIP);
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix");
    await user.click(commitButton());
    await waitFor(() => expect(runPlan).toHaveBeenCalled());
    act(() => useSelection.getState().select(TAB, OLD_HEAD));
    vi.mocked(getRefs).mockResolvedValue(refs({ kind: "branch", name: "main", target: NEW_HEAD }));
    await act(async () => finish({ generation: 3 }));

    expect(await screen.findByText("Committed b1c2d3e")).toBeInTheDocument();
    await waitFor(() => expect(getStatus).toHaveBeenCalled());
    expect(useSelection.getState().selectedByTab[TAB]).toBe(OLD_HEAD);
  });

  it("keeps the draft when the commit fails", async () => {
    vi.mocked(runPlan).mockRejectedValue({ kind: "nothingToCommit", message: "nothing" });
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix");
    await user.click(commitButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("There's nothing to commit.");
    expect(summary()).toHaveValue("Fix");
    expect(useSelection.getState().selectedByTab[TAB]).toBeUndefined();
  });

  it("explains a missing identity inline, with copyable commands, instead of a toast", async () => {
    vi.mocked(runPlan).mockRejectedValue({
      kind: "identityMissing",
      message: "Author identity unknown\n*** Please tell me who you are.",
    });
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix");
    await user.click(commitButton());

    const help = await screen.findByRole("alert");
    expect(help).toHaveTextContent("Git doesn't know who you are yet");
    expect(help).toHaveTextContent('git config --global user.name "Your Name"');
    expect(help).toHaveTextContent('git config --global user.email "you@example.com"');
    expect(screen.getAllByRole("alert")).toHaveLength(1);

    await user.click(within(help).getByRole("button", { name: "Copy commands" }));
    await expect(navigator.clipboard.readText()).resolves.toBe(
      'git config --global user.name "Your Name"\ngit config --global user.email "you@example.com"',
    );
    expect(summary()).toHaveValue("Fix");

    await user.type(summary(), "!");
    expect(screen.queryByText('git config --global user.name "Your Name"')).not.toBeInTheDocument();
  });

  it("clears the identity help on the next successful commit", async () => {
    vi.mocked(runPlan).mockRejectedValueOnce({ kind: "identityMissing", message: "who?" });
    const { user } = renderComposer();
    await settled();
    await user.type(summary(), "Fix");
    await user.click(commitButton());
    expect(await screen.findByText(/Git doesn't know who you are yet/)).toBeInTheDocument();

    fireEvent.click(commitButton());
    await waitFor(() => expect(runPlan).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText(/Git doesn't know who you are yet/)).not.toBeInTheDocument(),
    );
  });
});
