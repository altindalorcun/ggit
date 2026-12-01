import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { Toaster, toast } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { DiffSide } from "../../ipc/bindings/DiffSide";
import type { FileDiff } from "../../ipc/bindings/FileDiff";
import type { Hunk } from "../../ipc/bindings/Hunk";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import { appInfo } from "../../ipc/commands";
import {
  getStatus,
  getWorktreeDiff,
  planDiscardHunk,
  planStage,
  planStageHunk,
  planUnstage,
  planUnstageHunk,
  runPlan,
} from "../../ipc/repo";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { WIP } from "../graph/selection";
import { invalidateRepo } from "../repo/invalidateRepo";
import { useSettings } from "../settings/store";
import { DiffView, hunkTop } from "./DiffView";

vi.mock("../../ipc/repo", () => ({
  getCommitDetail: vi.fn(),
  getFileDiff: vi.fn(),
  getStatus: vi.fn(),
  getWorktreeDiff: vi.fn(),
  planStage: vi.fn(),
  planUnstage: vi.fn(),
  planStageHunk: vi.fn(),
  planUnstageHunk: vi.fn(),
  planDiscardHunk: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const PATH = "src/greet.ts";

function hunk(start: number, header = `@@ -${start},2 +${start},2 @@`): Hunk {
  return {
    header,
    oldStart: start,
    oldLines: 2,
    newStart: start,
    newLines: 2,
    lines: [
      { kind: "context", oldNo: start, newNo: start, text: `line ${start}`, highlights: [] },
      { kind: "del", oldNo: start + 1, newNo: null, text: `old ${start}`, highlights: [] },
      { kind: "add", oldNo: null, newNo: start + 1, text: `new ${start}`, highlights: [] },
    ],
  };
}

function diffOf(hunks: Hunk[]): FileDiff {
  return {
    path: PATH,
    binary: false,
    tooLarge: false,
    truncated: false,
    submodule: false,
    noNewlineAtEof: { old: false, new: false },
    hunks,
  };
}

const plan = (id: string, risky: OpPlanView["risky"] = null): OpPlanView => ({
  planId: id,
  commands: [{ args: ["apply", "--cached"], stdinPreview: null }],
  risky,
});

let client: QueryClient;

function renderDiff(side: DiffSide) {
  client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <DiffView tab={TAB} commitId={WIP} path={PATH} side={side} onClose={vi.fn()} />
      <GitActionHost />
      <Toaster dismissLabel="Dismiss" />
    </QueryClientProvider>,
  );
}

const hunkGroup = (i: number) => screen.getAllByRole("group")[i] as HTMLElement;

async function ready(label: string) {
  await waitFor(() =>
    expect(within(hunkGroup(0)).getByRole("button", { name: label })).toBeEnabled(),
  );
}

const sizes = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
};

describe("DiffView (working copy)", () => {
  beforeAll(async () => {
    await initI18n("en-US");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 600,
    });
  });

  afterAll(() => {
    if (sizes.clientHeight) {
      Object.defineProperty(HTMLElement.prototype, "clientHeight", sizes.clientHeight);
    }
  });

  beforeEach(() => {
    resetGitReadiness();
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getStatus).mockResolvedValue({
      head: { kind: "branch", name: "main", target: null },
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [{ path: PATH, oldPath: null, kind: "modified" }],
      unstaged: [{ path: PATH, oldPath: null, kind: "modified" }],
      untracked: [],
      conflicted: [],
      needsIndexRefresh: false,
      isClean: false,
    });
    vi.mocked(getWorktreeDiff).mockReset();
    vi.mocked(getWorktreeDiff).mockResolvedValue(diffOf([hunk(1), hunk(20), hunk(40)]));
    for (const fn of [planStage, planUnstage, planStageHunk, planUnstageHunk, planDiscardHunk]) {
      vi.mocked(fn).mockReset();
      vi.mocked(fn).mockResolvedValue(plan("p"));
    }
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  afterEach(() => {
    act(() => toast.dismiss());
  });

  it("loads the side's diff and labels it", async () => {
    renderDiff("unstaged");
    expect(await screen.findByText("new 20")).toBeInTheDocument();
    expect(getWorktreeDiff).toHaveBeenCalledWith("/r/a", PATH, "unstaged");
    expect(screen.getByText("Unstaged")).toBeInTheDocument();
  });

  it("Stage hunk calls planStageHunk(path, 'unstaged', i) with the header on screen", async () => {
    const user = userEvent.setup();
    renderDiff("unstaged");
    await screen.findByText("new 20");
    await ready("Stage hunk");
    await user.click(within(hunkGroup(1)).getByRole("button", { name: "Stage hunk" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "p"));
    expect(planStageHunk).toHaveBeenCalledWith("/r/a", PATH, "unstaged", 1, "@@ -20,2 +20,2 @@");
  });

  it("hunk buttons show their git command in the tooltip", async () => {
    renderDiff("unstaged");
    await screen.findByText("new 20");
    await ready("Stage hunk");
    const cases: [string, string][] = [
      ["Stage hunk", "git apply --cached -"],
      ["Discard hunk", "git apply --reverse -"],
    ];
    for (const [name, command] of cases) {
      const button = within(hunkGroup(0)).getByRole("button", { name });
      act(() => button.focus());
      const tooltip = await screen.findByRole("tooltip");
      expect(within(tooltip).getByText(command)).toBeInTheDocument();
      act(() => button.blur());
      await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    }
  });

  it("Discard hunk asks first, stating the lines lost", async () => {
    const user = userEvent.setup();
    vi.mocked(planDiscardHunk).mockResolvedValue(
      plan("d", { kind: "discardHunk", path: PATH, lines: 2 }),
    );
    renderDiff("unstaged");
    await screen.findByText("new 20");
    await ready("Discard hunk");
    await user.click(within(hunkGroup(2)).getByRole("button", { name: "Discard hunk" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(`2 lines in ${PATH} will be lost.`);
    expect(planDiscardHunk).toHaveBeenCalledWith("/r/a", PATH, 2, "@@ -40,2 +40,2 @@");
    expect(runPlan).not.toHaveBeenCalled();
  });

  it("offers only Unstage hunk on the staged side", async () => {
    const user = userEvent.setup();
    renderDiff("staged");
    await screen.findByText("new 20");
    await ready("Unstage hunk");
    const group = hunkGroup(0);
    expect(within(group).queryByRole("button", { name: "Stage hunk" })).toBeNull();
    expect(within(group).queryByRole("button", { name: "Discard hunk" })).toBeNull();
    await user.click(within(group).getByRole("button", { name: "Unstage hunk" }));
    await waitFor(() =>
      expect(planUnstageHunk).toHaveBeenCalledWith("/r/a", PATH, 0, "@@ -1,2 +1,2 @@"),
    );
    await user.click(screen.getByRole("button", { name: "Unstage file" }));
    await waitFor(() => expect(planUnstage).toHaveBeenCalledWith("/r/a", [PATH]));
  });

  it("offers Stage hunk and Stage file for an untracked file", async () => {
    const user = userEvent.setup();
    vi.mocked(getWorktreeDiff).mockResolvedValue(diffOf([hunk(1)]));
    renderDiff("untracked");
    await screen.findByText("new 1");
    await ready("Stage hunk");
    expect(within(hunkGroup(0)).queryByRole("button", { name: "Discard hunk" })).toBeNull();
    await user.click(within(hunkGroup(0)).getByRole("button", { name: "Stage hunk" }));
    await waitFor(() =>
      expect(planStageHunk).toHaveBeenCalledWith("/r/a", PATH, "untracked", 0, "@@ -1,2 +1,2 @@"),
    );
    await user.click(screen.getByRole("button", { name: "Stage file" }));
    await waitFor(() => expect(planStage).toHaveBeenCalledWith("/r/a", [PATH]));
  });

  it("refetches after an action and keeps the acted hunk where it was", async () => {
    const user = userEvent.setup();
    renderDiff("unstaged");
    await screen.findByText("new 40");
    await ready("Stage hunk");
    const scroller = screen.getByTestId("diff-scroller");
    const before = diffOf([hunk(1), hunk(20), hunk(40)]);
    // Hunk 1 sits 30px below the top of the viewport.
    scroller.scrollTop = hunkTop(before, 1, true) - 30;

    // Staging hunk 1 leaves hunks 0 and (old) 2, and hunk 0 grew (the file changed
    // above it too): the new hunk 1 must land where the old one was, at a new offset.
    const grown = { ...hunk(1), lines: [...hunk(1).lines, ...hunk(5).lines] };
    const after = diffOf([grown, hunk(40)]);
    expect(hunkTop(after, 1, true)).not.toBe(hunkTop(before, 1, true));
    vi.mocked(runPlan).mockImplementation(async () => {
      vi.mocked(getWorktreeDiff).mockResolvedValue(after);
      invalidateRepo("/r/a", { worktree: true }, client);
      return { generation: 2 };
    });
    await user.click(within(hunkGroup(1)).getByRole("button", { name: "Stage hunk" }));
    await waitFor(() => expect(screen.queryByText("new 20")).not.toBeInTheDocument());
    expect(getWorktreeDiff).toHaveBeenCalledTimes(2);
    expect(scroller.scrollTop).toBe(hunkTop(after, 1, true) - 30);
  });

  it("clamps the kept position when the acted hunk was the last one", async () => {
    const user = userEvent.setup();
    renderDiff("unstaged");
    await screen.findByText("new 40");
    await ready("Stage hunk");
    const scroller = screen.getByTestId("diff-scroller");
    scroller.scrollTop = hunkTop(diffOf([hunk(1), hunk(20), hunk(40)]), 2, true) - 10;

    const after = diffOf([hunk(1), hunk(20)]);
    vi.mocked(runPlan).mockImplementation(async () => {
      vi.mocked(getWorktreeDiff).mockResolvedValue(after);
      invalidateRepo("/r/a", { worktree: true }, client);
      return { generation: 2 };
    });
    await user.click(within(hunkGroup(2)).getByRole("button", { name: "Stage hunk" }));
    await waitFor(() => expect(screen.queryByText("new 40")).not.toBeInTheDocument());
    expect(scroller.scrollTop).toBe(hunkTop(after, 1, true) - 10);
  });
});
