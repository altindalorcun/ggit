import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { toast, Toaster, TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { CommitDetail } from "../../ipc/bindings/CommitDetail";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import {
  findCommitRow,
  getCommitDetail,
  getRefs,
  getStashDetail,
  getStashFileDiff,
  planStashApply,
  planStashDrop,
  planStashPop,
  runPlan,
} from "../../ipc/repo";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { useTargetActions } from "../actions/useRepoActions";
import { resetGitReadiness } from "../git/useGitReady";
import { useSelection } from "../graph/selection";
import { useSettings } from "../settings/store";
import { RefsSidebar } from "../sidebar/RefsSidebar";
import { useSidebar } from "../sidebar/store";
import { CommitDetailPanel } from "./CommitDetailPanel";
import { useDiffView } from "./diffStore";
import { DiffView } from "./DiffView";

vi.mock("../../ipc/repo", () => ({
  findCommitRow: vi.fn(),
  getCommitDetail: vi.fn(),
  getStashDetail: vi.fn(),
  getStashFileDiff: vi.fn(),
  getRefs: vi.fn(),
  planStashApply: vi.fn(),
  planStashDrop: vi.fn(),
  planStashPop: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);
const STASH0 = "5".repeat(40);
const STASH1 = "6".repeat(40);

const REFS: RefsSnapshot = {
  head: { kind: "branch", name: "main", target: MAIN },
  local: [{ name: "main", target: MAIN, upstream: null, isHead: true }],
  remotes: [],
  tags: [],
  stashes: [
    { index: 0, message: "On main: try the sidebar", target: STASH0 },
    { index: 1, message: "On main: spi‮ke", target: STASH1 },
  ],
  operation: "none",
  conflictedCount: 0,
};

function detail(id: string, message: string): CommitDetail {
  return {
    id,
    parents: [MAIN, "7".repeat(40)],
    message,
    authorName: "Ada",
    authorEmail: "ada@example.com",
    authorTime: 0,
    committerName: "Ada",
    committerEmail: "ada@example.com",
    committerTime: 0,
    files: [
      {
        path: "src/a.ts",
        oldPath: null,
        status: "modified",
        additions: 1,
        deletions: 1,
        binary: false,
        tooLarge: false,
      },
    ],
  };
}

/** A stash's detail as `get_stash_detail` gives it: its untracked files listed as added. */
function withUntracked(d: CommitDetail): CommitDetail {
  const added = (path: string) => ({
    path,
    oldPath: null,
    status: "added" as const,
    additions: 2,
    deletions: 0,
    binary: false,
    tooLarge: false,
  });
  return { ...d, files: [...d.files, added("notes/new.md"), added("todo.txt")] };
}

/** What `get_refs` answers; a run that removes a stash drops it from here. */
let current: RefsSnapshot;

/** Removes stash `id` from the refs once git runs, as a drop or a clean pop would. */
function runRemovesStash(id: string) {
  vi.mocked(runPlan).mockImplementation(async () => {
    current = {
      ...current,
      stashes: current.stashes.filter((s) => s.target !== id).map((s, index) => ({ ...s, index })),
    };
    return { generation: 2 };
  });
}

/** Pops the newest stash from elsewhere (the toolbar's Pop, say). */
function PopNewest() {
  const pop = useTargetActions(TAB, { kind: "stash", index: 0, id: STASH0 }).find(
    (a) => a.id === "popStash",
  );
  return (
    <button type="button" aria-disabled={pop?.disabled || undefined} onClick={() => pop?.perform()}>
      pop newest
    </button>
  );
}

/** The diff the detail's file list opened, as AppShell shows it. */
function OpenDiff() {
  const open = useDiffView((s) => s.open);
  if (open === null) return null;
  return <DiffView tab={TAB} commitId={open.commitId} path={open.path} onClose={() => {}} />;
}

function renderPanels() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <TooltipProvider>
        <RefsSidebar tab={TAB} />
        <aside id="detail-region">
          <CommitDetailPanel tab={TAB} />
        </aside>
        <OpenDiff />
        <PopNewest />
        <GitActionHost />
        <Toaster dismissLabel="Dismiss" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

async function stashRow(name: RegExp) {
  const stashes = await screen.findByRole("group", { name: /Stashes/ });
  return within(stashes).findByRole("button", { name });
}

describe("stash detail", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    localStorage.clear();
    resetGitReadiness();
    act(() => toast.dismiss());
    useSidebar.setState({ collapsed: {}, filterByTab: {} });
    useSelection.setState({ selectedByTab: {} });
    act(() => useDiffView.getState().close());
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getRefs).mockReset();
    current = REFS;
    vi.mocked(getRefs).mockImplementation(async () => current);
    // Stash commits are not in the graph.
    vi.mocked(findCommitRow).mockReset();
    vi.mocked(findCommitRow).mockResolvedValue({ row: null, graphGeneration: 1 });
    vi.mocked(getCommitDetail).mockReset();
    vi.mocked(getCommitDetail).mockImplementation(async (_repo, id) =>
      detail(id, id === MAIN ? "Initial commit" : "On main: try the sidebar"),
    );
    vi.mocked(getStashDetail).mockReset();
    vi.mocked(getStashDetail).mockImplementation(async (_repo, id) =>
      withUntracked(detail(id, "On main: try the sidebar")),
    );
    vi.mocked(getStashFileDiff).mockReset();
    for (const fn of [planStashApply, planStashPop]) {
      vi.mocked(fn).mockReset();
      vi.mocked(fn).mockResolvedValue({ planId: "p", commands: [], risky: null });
    }
    vi.mocked(planStashDrop).mockReset();
    vi.mocked(planStashDrop).mockResolvedValue({
      planId: "drop",
      commands: [{ args: ["stash", "drop", "stash@{0}"], stdinPreview: null }],
      risky: { kind: "dropStash", index: 0, message: "On main: try the sidebar", files: 3 },
    });
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  it("selecting a stash shows its commit with a stash header and Apply, Pop and Drop", async () => {
    const user = userEvent.setup();
    renderPanels();
    await user.click(await stashRow(/^try the sidebar/));
    expect(useSelection.getState().selectedByTab[TAB.id]).toBe(STASH0);

    const header = await screen.findByRole("region", { name: "Stash · try the sidebar" });
    await waitFor(() => expect(getStashDetail).toHaveBeenCalledWith("/r/a", STASH0));
    const apply = within(header).getByRole("button", { name: "Apply Stash" });
    const pop = within(header).getByRole("button", { name: "Pop Stash" });
    expect(within(header).getByRole("button", { name: "Drop Stash…" })).toBeInTheDocument();
    // The stash's own commit and files load by id, without a graph row.
    expect(await screen.findByRole("button", { name: /a\.ts/ })).toBeInTheDocument();

    await waitFor(() => expect(apply).not.toHaveAttribute("aria-disabled"));
    await user.click(apply);
    await waitFor(() => expect(planStashApply).toHaveBeenCalledWith("/r/a", 0, STASH0));
    await waitFor(() => expect(runPlan).toHaveBeenCalledTimes(1));
    await user.click(pop);
    await waitFor(() => expect(planStashPop).toHaveBeenCalledWith("/r/a", 0, STASH0));
  });

  it("lists a stash's untracked files with their diffs, as many as Drop names", async () => {
    const user = userEvent.setup();
    vi.mocked(getStashFileDiff).mockResolvedValue({
      path: "todo.txt",
      binary: false,
      tooLarge: false,
      truncated: false,
      submodule: false,
      noNewlineAtEof: { old: false, new: false },
      hunks: [
        {
          header: "@@ -0,0 +1,2 @@",
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          lines: [
            { kind: "add", oldNo: null, newNo: 1, text: "buy milk", highlights: [] },
            { kind: "add", oldNo: null, newNo: 2, text: "ship it", highlights: [] },
          ],
        },
      ],
    });
    renderPanels();
    await user.click(await stashRow(/^try the sidebar/));
    expect(await screen.findByRole("heading", { name: "3 changed files" })).toBeInTheDocument();
    expect(getStashDetail).toHaveBeenCalledWith("/r/a", STASH0);
    expect(getCommitDetail).not.toHaveBeenCalledWith("/r/a", STASH0);
    await user.click(await screen.findByRole("button", { name: /todo\.txt/ }));
    await waitFor(() => expect(getStashFileDiff).toHaveBeenCalledWith("/r/a", STASH0, "todo.txt"));
    expect(await screen.findByText("buy milk")).toBeInTheDocument();

    // The Drop dialog counts the same three files.
    const header = screen.getByRole("region", { name: "Stash · try the sidebar" });
    const drop = within(header).getByRole("button", { name: "Drop Stash…" });
    await waitFor(() => expect(drop).not.toHaveAttribute("aria-disabled"));
    await user.click(drop);
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("with 3 changed files");
  });

  it("asks before dropping, naming the stash and how many files it holds", async () => {
    const user = userEvent.setup();
    renderPanels();
    await user.click(await stashRow(/^try the sidebar/));
    const header = await screen.findByRole("region", { name: "Stash · try the sidebar" });
    const drop = within(header).getByRole("button", { name: "Drop Stash…" });
    await waitFor(() => expect(drop).not.toHaveAttribute("aria-disabled"));
    await user.click(drop);

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveAccessibleName("Drop stash?");
    expect(dialog).toHaveTextContent(
      "The stash “On main: try the sidebar” with 3 changed files will be deleted.",
    );
    expect(planStashDrop).toHaveBeenCalledWith("/r/a", 0, STASH0);
    expect(runPlan).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Drop stash" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "drop"));
  });

  it("escapes the stash message in the header", async () => {
    const user = userEvent.setup();
    renderPanels();
    await user.click(await stashRow(/^spi/));
    expect(await screen.findByRole("region", { name: "Stash · spi\\u202eke" })).toBeInTheDocument();
  });

  it("clears the selection when the selected stash is dropped", async () => {
    const user = userEvent.setup();
    runRemovesStash(STASH0);
    renderPanels();
    await user.click(await stashRow(/^try the sidebar/));
    const header = await screen.findByRole("region", { name: "Stash · try the sidebar" });
    const drop = within(header).getByRole("button", { name: "Drop Stash…" });
    await waitFor(() => expect(drop).not.toHaveAttribute("aria-disabled"));
    await user.click(drop);
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Drop stash" }));

    await waitFor(() => expect(useSelection.getState().selectedByTab[TAB.id]).toBeNull());
    expect(await screen.findByText("No commit selected")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /^Stash/ })).not.toBeInTheDocument();
  });

  it("clears the selection when the selected stash is popped", async () => {
    const user = userEvent.setup();
    runRemovesStash(STASH0);
    renderPanels();
    await user.click(await stashRow(/^try the sidebar/));
    const header = await screen.findByRole("region", { name: "Stash · try the sidebar" });
    const pop = within(header).getByRole("button", { name: "Pop Stash" });
    await waitFor(() => expect(pop).not.toHaveAttribute("aria-disabled"));
    await user.click(pop);

    await waitFor(() => expect(useSelection.getState().selectedByTab[TAB.id]).toBeNull());
    expect(await screen.findByText("No commit selected")).toBeInTheDocument();
  });

  it("keeps an unrelated selection when another stash is popped", async () => {
    const user = userEvent.setup();
    runRemovesStash(STASH0);
    renderPanels();
    await user.click(await stashRow(/^spi/));
    expect(useSelection.getState().selectedByTab[TAB.id]).toBe(STASH1);
    const pop = screen.getByRole("button", { name: "pop newest" });
    await waitFor(() => expect(pop).not.toHaveAttribute("aria-disabled"));
    await user.click(pop);

    await waitFor(() => expect(planStashPop).toHaveBeenCalledWith("/r/a", 0, STASH0));
    await waitFor(() => expect(runPlan).toHaveBeenCalledTimes(1));
    // The refreshed refs were read (the selection was a stash) and still hold it.
    await waitFor(() => expect(getRefs).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(useSelection.getState().selectedByTab[TAB.id]).toBe(STASH1);
  });

  it("shows no stash header for an ordinary commit", async () => {
    renderPanels();
    act(() => useSelection.getState().select(TAB.id, MAIN));
    expect(await screen.findByText("Initial commit")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /^Stash/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply Stash" })).not.toBeInTheDocument();
  });
});
