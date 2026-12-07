import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { Toaster, toast } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { StatusEntry } from "../../ipc/bindings/StatusEntry";
import type { WorkingStatus } from "../../ipc/bindings/WorkingStatus";
import { appInfo } from "../../ipc/commands";
import { useState } from "react";
import { DETAIL_REGION_ID } from "../../app/regions";
import type { ConflictFile } from "../../ipc/bindings/ConflictFile";
import {
  getConflict,
  getMergetoolConfig,
  getOperationState,
  getStatus,
  openInEditor,
  revealInFolder,
  planTakeSide,
  planMarkResolved,
  planDiscard,
  planStage,
  planCommit,
  planUnstage,
  refreshRepository,
  runPlan,
} from "../../ipc/repo";
import { ActionDialogHost } from "../actions/ActionDialogHost";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { useDiffView } from "../commit-detail/diffStore";
import { ConflictView } from "../conflicts/ConflictView";
import { resetGitReadiness } from "../git/useGitReady";
import { WIP } from "../graph/selection";
import { resetRepoGenerations } from "../repo/generation";
import { invalidateRepo } from "../repo/invalidateRepo";
import { useSettings } from "../settings/store";
import { ChangesPanel } from "./ChangesPanel";
import { useCommitDraft } from "./commitDraft";

vi.mock("../../ipc/repo", () => ({
  getStatus: vi.fn(),
  planStage: vi.fn(),
  planUnstage: vi.fn(),
  planDiscard: vi.fn(),
  runPlan: vi.fn(),
  refreshRepository: vi.fn(),
  getRefs: vi.fn(async () => ({
    head: { kind: "branch", name: "main", target: "a".repeat(40) },
    local: [],
    remotes: [],
    tags: [],
    stashes: [],
    // Conflicts with no operation in progress, as a stash pop leaves them.
    operation: "none",
    conflictedCount: 1,
  })),
  getCommitDetail: vi.fn(),
  planCommit: vi.fn(),
  planTakeSide: vi.fn(),
  planMarkResolved: vi.fn(),
  getConflict: vi.fn(),
  getOperationState: vi.fn(),
  getMergetoolConfig: vi.fn(),
  openInEditor: vi.fn(),
  revealInFolder: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));
vi.mock("../../design/platform", () => ({ isMac: () => true, isWindows: () => false }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };

const STATUS: WorkingStatus = {
  head: { kind: "branch", name: "main", target: "a".repeat(40) },
  upstream: null,
  staged: [
    { path: "docs/guide.md", oldPath: null, kind: "modified" },
    { path: "src/new-name.ts", oldPath: "src/old-name.ts", kind: "renamed" },
  ],
  unstaged: [
    { path: "src/app.ts", oldPath: null, kind: "modified" },
    { path: "src/gone.ts", oldPath: null, kind: "deleted" },
  ],
  untracked: [{ path: "src/notes.txt", oldPath: null, kind: "untracked" }],
  conflicted: [{ path: "src/merge.ts", oldPath: null, kind: "conflicted" }],
  needsIndexRefresh: false,
  isClean: false,
};

function conflictFile(path: string, markerCount = 0): ConflictFile {
  const stage = { oid: "b".repeat(40), mode: 0o100644 };
  return {
    path,
    kind: "bothModified",
    base: stage,
    ours: stage,
    theirs: stage,
    worktreeOid: "c".repeat(40),
    text: { kind: "unavailable", reason: "binary" },
    markerCount,
  };
}

const TWO_CONFLICTS: WorkingStatus = {
  ...STATUS,
  conflicted: [
    { path: "src/merge.ts", oldPath: null, kind: "conflicted" },
    { path: "src/other.ts", oldPath: null, kind: "conflicted" },
  ],
};

const plan = (id: string, risky: OpPlanView["risky"] = null): OpPlanView => ({
  planId: id,
  commands: [{ args: ["add", "--", "x"], stdinPreview: null }],
  risky,
});

function renderPanel(client = createQueryClient()) {
  render(
    <QueryClientProvider client={client}>
      <ChangesPanel tab={TAB} />
      <GitActionHost />
      <ActionDialogHost />
      <Toaster dismissLabel="Dismiss" />
    </QueryClientProvider>,
  );
  return client;
}

const section = (name: RegExp) => screen.getByRole("region", { name });
/** A file row's main button: named by its status, file name and directory. */
const row = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/[.]/g, "\\.");
  return screen.getByRole("button", { name: new RegExp(`(^| )${name}( |$)`) });
};

/** The row's action buttons live beside its main button, inside the same list item. */
function actionOf(path: string, action: string): HTMLElement {
  const item = row(path).closest("li");
  if (!item) throw new Error(`no row for ${path}`);
  return within(item).getByRole("button", { name: action });
}

async function ready() {
  await screen.findByRole("region", { name: /Unstaged/ });
  await waitFor(() => expect(actionOf("src/app.ts", "Stage")).toBeEnabled());
}

describe("ChangesPanel", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    useGitActionStore.setState({ pending: null, busy: false });
    useDiffView.setState({ open: null });
    useCommitDraft.setState({ drafts: {}, mergePrefilled: {}, mergePrefill: {} });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getStatus).mockReset();
    vi.mocked(getStatus).mockResolvedValue(STATUS);
    for (const fn of [planStage, planUnstage, planDiscard]) vi.mocked(fn).mockReset();
    vi.mocked(planStage).mockResolvedValue(plan("stage"));
    vi.mocked(planUnstage).mockResolvedValue(plan("unstage"));
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
    vi.mocked(refreshRepository).mockReset();
    vi.mocked(planTakeSide).mockReset();
    vi.mocked(planTakeSide).mockResolvedValue(plan("take"));
    vi.mocked(planMarkResolved).mockReset();
    vi.mocked(planMarkResolved).mockResolvedValue(plan("mark"));
    vi.mocked(getOperationState).mockResolvedValue({
      operation: "merging",
      ours: { name: "main", summary: null },
      theirs: { name: "feature", summary: null },
      mergeMessage: null,
    });
    vi.mocked(getMergetoolConfig).mockResolvedValue({ tool: "meld", gui: false });
    vi.mocked(getConflict).mockImplementation(async (_id, path) => conflictFile(path));
    vi.mocked(openInEditor).mockReset();
    vi.mocked(openInEditor).mockResolvedValue(undefined);
    vi.mocked(revealInFolder).mockReset();
    vi.mocked(revealInFolder).mockResolvedValue(undefined);
    useSettings.setState({ editorCommand: "" });
  });

  afterEach(() => {
    act(() => toast.dismiss());
  });

  it("lists unstaged (with untracked) and staged files with counts", async () => {
    renderPanel();
    const unstaged = await screen.findByRole("region", { name: /Unstaged/ });
    expect(within(unstaged).getByRole("heading")).toHaveTextContent("3");
    expect(within(unstaged).getAllByRole("listitem")).toHaveLength(3);
    expect(within(unstaged).getByLabelText("Untracked")).toBeInTheDocument();
    expect(within(unstaged).getByLabelText("Deleted")).toBeInTheDocument();

    const staged = section(/^Staged/);
    expect(within(staged).getByRole("heading")).toHaveTextContent("2");
    expect(within(staged).getByText("from src/old-name.ts")).toBeInTheDocument();
    expect(getStatus).toHaveBeenCalledWith("/r/a");
  });

  it("Stage button runs planStage([path]) via useGitAction", async () => {
    const user = userEvent.setup();
    renderPanel();
    await ready();
    await user.click(actionOf("src/app.ts", "Stage"));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "stage"));
    expect(planStage).toHaveBeenCalledTimes(1);
    expect(planStage).toHaveBeenCalledWith("/r/a", ["src/app.ts"]);
  });

  it("row actions explain themselves and show their git command in the tooltip", async () => {
    renderPanel();
    await ready();
    const cases: [string, string, string][] = [
      ["src/app.ts", "Stage", "git add -- <file>"],
      ["src/app.ts", "Discard", "git restore --worktree -- <file>"],
      ["docs/guide.md", "Unstage", "git restore --staged -- <file>"],
    ];
    for (const [path, name, command] of cases) {
      act(() => actionOf(path, name).focus());
      const tooltip = await screen.findByRole("tooltip");
      expect(within(tooltip).getByText(command)).toBeInTheDocument();
      act(() => actionOf(path, name).blur());
      await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    }
  });

  it("Unstage on a staged rename unstages both of its paths", async () => {
    const user = userEvent.setup();
    renderPanel();
    await ready();
    await user.click(actionOf("src/new-name.ts", "Unstage"));
    await waitFor(() =>
      expect(planUnstage).toHaveBeenCalledWith("/r/a", ["src/new-name.ts", "src/old-name.ts"]),
    );
  });

  it("Space stages the focused row without opening its diff", async () => {
    const user = userEvent.setup();
    renderPanel();
    await ready();
    row("src/notes.txt").focus();
    await user.keyboard(" ");
    await waitFor(() => expect(planStage).toHaveBeenCalledWith("/r/a", ["src/notes.txt"]));
    expect(useDiffView.getState().open).toBeNull();
  });

  it("Shift+Space acts like Space and never clicks the row", async () => {
    const user = userEvent.setup();
    renderPanel();
    await ready();
    row("src/app.ts").focus();
    await user.keyboard("{Shift>} {/Shift}");
    await waitFor(() => expect(planStage).toHaveBeenCalledWith("/r/a", ["src/app.ts"]));
    expect(useDiffView.getState().open).toBeNull();
  });

  it("Space unstages a focused staged row", async () => {
    const user = userEvent.setup();
    renderPanel();
    await ready();
    row("docs/guide.md").focus();
    await user.keyboard(" ");
    await waitFor(() => expect(planUnstage).toHaveBeenCalledWith("/r/a", ["docs/guide.md"]));
  });

  it("multi-select Discard shows the risky dialog listing all paths", async () => {
    const user = userEvent.setup();
    vi.mocked(planDiscard).mockResolvedValue(
      plan("discard", {
        kind: "discardChanges",
        revert: ["src/app.ts", "src/gone.ts"],
        delete: ["src/notes.txt"],
      }),
    );
    renderPanel();
    await ready();
    await user.click(row("src/app.ts"));
    await user.keyboard("{Shift>}");
    await user.click(row("src/notes.txt"));
    await user.keyboard("{/Shift}");
    expect(row("src/gone.ts")).toHaveAttribute("aria-pressed", "true");

    await user.click(actionOf("src/notes.txt", "Discard"));
    const dialog = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    expect(planDiscard).toHaveBeenCalledTimes(1);
    // Rows are listed by path; the batch keeps that order.
    expect(planDiscard).toHaveBeenCalledWith("/r/a", [
      "src/app.ts",
      "src/gone.ts",
      "src/notes.txt",
    ]);
    expect(dialog).toHaveTextContent("These files will be permanently deleted: src/notes.txt.");
    expect(dialog).toHaveTextContent(
      "Changes in these files will be lost: src/app.ts, src/gone.ts.",
    );
    expect(runPlan).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "discard"));
  });

  it("⌘-click toggles rows in and out of the selection", async () => {
    const user = userEvent.setup();
    renderPanel();
    await ready();
    await user.click(row("src/app.ts"));
    await user.keyboard("{Meta>}");
    await user.click(row("src/notes.txt"));
    await user.keyboard("{/Meta}");
    expect(row("src/app.ts")).toHaveAttribute("aria-pressed", "true");
    expect(row("src/gone.ts")).toHaveAttribute("aria-pressed", "false");
    expect(row("src/notes.txt")).toHaveAttribute("aria-pressed", "true");

    await user.click(actionOf("src/app.ts", "Stage"));
    await waitFor(() =>
      expect(planStage).toHaveBeenCalledWith("/r/a", ["src/app.ts", "src/notes.txt"]),
    );
  });

  it("Stage All and Unstage All act on their whole section", async () => {
    const user = userEvent.setup();
    renderPanel();
    await ready();
    await user.click(within(section(/Unstaged/)).getByRole("button", { name: "Stage All" }));
    await waitFor(() =>
      expect(planStage).toHaveBeenCalledWith("/r/a", [
        "src/app.ts",
        "src/gone.ts",
        "src/notes.txt",
      ]),
    );
    await user.click(within(section(/^Staged/)).getByRole("button", { name: "Unstage All" }));
    await waitFor(() =>
      expect(planUnstage).toHaveBeenCalledWith("/r/a", [
        "docs/guide.md",
        "src/new-name.ts",
        "src/old-name.ts",
      ]),
    );
  });

  it("lists conflicted files with a hint, without stage or discard controls", async () => {
    renderPanel();
    const conflicts = await screen.findByRole("region", { name: /Conflicts/ });
    expect(within(conflicts).getByText("merge.ts")).toBeInTheDocument();
    expect(within(conflicts).getByText("Select a file to resolve it")).toBeInTheDocument();
    expect(within(conflicts).queryByRole("button", { name: /Stage|Discard/ })).toBeNull();
  });

  it("a click, or Enter, on a conflicted file opens the Conflict View", async () => {
    const user = userEvent.setup();
    renderPanel();
    await ready();
    await user.click(row("src/merge.ts"));
    expect(useDiffView.getState().open).toEqual({
      tabId: TAB.id,
      commitId: WIP,
      path: "src/merge.ts",
      conflict: true,
    });
    expect(row("src/merge.ts")).toHaveAttribute("aria-current", "true");

    act(() => useDiffView.getState().close());
    row("src/merge.ts").focus();
    await user.keyboard("{Enter}");
    expect(useDiffView.getState().open).toMatchObject({ path: "src/merge.ts", conflict: true });
  });

  it("the row menu takes a side for every selected conflicted file as one plan", async () => {
    vi.mocked(getStatus).mockResolvedValue(TWO_CONFLICTS);
    const user = userEvent.setup();
    renderPanel();
    await ready();
    await user.click(row("src/merge.ts"));
    await user.keyboard("{Shift>}");
    await user.click(row("src/other.ts"));
    await user.keyboard("{/Shift}");
    expect(row("src/merge.ts")).toHaveAttribute("aria-pressed", "true");

    await user.pointer({ keys: "[MouseRight]", target: row("src/other.ts") });
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((i) => i.textContent),
      ).toEqual([
        "Take Ours",
        "Take Theirs",
        "Mark Resolved",
        "Open in Mergetool",
        "Open in Editor",
        "Show in Finder",
      ]),
    );
    await waitFor(() =>
      expect(within(menu).getByRole("menuitem", { name: "Take Ours" })).not.toHaveAttribute(
        "data-disabled",
      ),
    );
    await user.click(within(menu).getByRole("menuitem", { name: "Take Ours" }));
    await waitFor(() =>
      expect(planTakeSide).toHaveBeenCalledWith("/r/a", ["src/merge.ts", "src/other.ts"], "ours"),
    );
    expect(planTakeSide).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "take"));
  });

  describe("Mark Resolved from the row menu", () => {
    // The Action dialog host shows dialogs for open tabs only.
    beforeEach(() => {
      useTabs.setState({ tabs: [TAB], activeId: TAB.id, newTab: null, restoring: false });
    });
    afterEach(() => {
      useTabs.setState({ tabs: [], activeId: null });
      localStorage.clear();
    });
    async function markResolvedFromMenu(user: ReturnType<typeof userEvent.setup>, path: string) {
      await user.pointer({ keys: "[MouseRight]", target: row(path) });
      const menu = await screen.findByRole("menu");
      const item = within(menu).getByRole("menuitem", { name: "Mark Resolved" });
      await waitFor(() => expect(item).not.toHaveAttribute("data-disabled"));
      await user.click(item);
    }

    it("runs straight away when the file has no markers left", async () => {
      const user = userEvent.setup();
      renderPanel();
      await ready();
      await markResolvedFromMenu(user, "src/merge.ts");
      await waitFor(() => expect(planMarkResolved).toHaveBeenCalledWith("/r/a", ["src/merge.ts"]));
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });

    it("asks first while the file still has markers, counting them", async () => {
      vi.mocked(getConflict).mockImplementation(async (_id, path) => conflictFile(path, 3));
      const user = userEvent.setup();
      renderPanel();
      await ready();
      await markResolvedFromMenu(user, "src/merge.ts");
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent(
        "src/merge.ts still has 3 conflict markers. Mark it resolved anyway?",
      );
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(planMarkResolved).not.toHaveBeenCalled();

      await markResolvedFromMenu(user, "src/merge.ts");
      await user.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: "Mark Resolved",
        }),
      );
      await waitFor(() => expect(planMarkResolved).toHaveBeenCalledWith("/r/a", ["src/merge.ts"]));
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "mark"));
    });

    it("says how many of a selection still have markers, then marks them all", async () => {
      vi.mocked(getStatus).mockResolvedValue(TWO_CONFLICTS);
      vi.mocked(getConflict).mockImplementation(async (_id, path) =>
        conflictFile(path, path === "src/other.ts" ? 2 : 0),
      );
      const user = userEvent.setup();
      renderPanel();
      await ready();
      await user.click(row("src/merge.ts"));
      await user.keyboard("{Shift>}");
      await user.click(row("src/other.ts"));
      await user.keyboard("{/Shift}");
      await markResolvedFromMenu(user, "src/other.ts");
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent(
        "1 of the 2 selected files still has conflict markers. Mark them all resolved anyway?",
      );
      expect(planMarkResolved).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole("button", { name: "Mark Resolved" }));
      await waitFor(() =>
        expect(planMarkResolved).toHaveBeenCalledWith("/r/a", ["src/merge.ts", "src/other.ts"]),
      );
    });

    it("asks when a file could not be read for markers", async () => {
      vi.mocked(getConflict).mockRejectedValue({ kind: "io", message: "unreadable" });
      const user = userEvent.setup();
      renderPanel();
      await ready();
      await markResolvedFromMenu(user, "src/merge.ts");
      expect(await screen.findByRole("alertdialog")).toHaveTextContent(
        "1 file couldn't be checked for conflict markers. Mark it resolved anyway?",
      );
      expect(planMarkResolved).not.toHaveBeenCalled();
    });
  });

  describe("file menu", () => {
    const SPACED: WorkingStatus = {
      ...STATUS,
      unstaged: [{ path: "a b.txt", oldPath: null, kind: "modified" }],
      staged: [{ path: "docs/guide.md", oldPath: null, kind: "modified" }],
      untracked: [],
    };

    it("Open in Editor passes the editor setting and the repo-relative path", async () => {
      vi.mocked(getStatus).mockResolvedValue(SPACED);
      useSettings.setState({ editorCommand: "code" });
      const user = userEvent.setup();
      renderPanel();
      await screen.findByRole("region", { name: /Unstaged/ });
      await user.pointer({ keys: "[MouseRight]", target: row("a b.txt") });
      const menu = await screen.findByRole("menu");
      await user.click(within(menu).getByRole("menuitem", { name: "Open in Editor" }));
      expect(openInEditor).toHaveBeenCalledWith("/r/a", "a b.txt", "code");
    });

    it("Show in Finder reveals the file; the Menu key reaches staged rows too", async () => {
      vi.mocked(getStatus).mockResolvedValue(SPACED);
      const user = userEvent.setup();
      renderPanel();
      await screen.findByRole("region", { name: /Unstaged/ });
      await screen.findByText("guide.md");
      row("docs/guide.md").focus();
      await user.keyboard("{ContextMenu}");
      const menu = await screen.findByRole("menu");
      await user.click(within(menu).getByRole("menuitem", { name: "Show in Finder" }));
      expect(revealInFolder).toHaveBeenCalledWith("/r/a", "docs/guide.md");
    });

    it("a failed launch is reported, not thrown", async () => {
      vi.mocked(getStatus).mockResolvedValue(SPACED);
      vi.mocked(openInEditor).mockRejectedValue({ kind: "editorFailed", message: "nope: x" });
      const user = userEvent.setup();
      renderPanel();
      await screen.findByRole("region", { name: /Unstaged/ });
      await user.pointer({ keys: "[MouseRight]", target: row("a b.txt") });
      const menu = await screen.findByRole("menu");
      await user.click(within(menu).getByRole("menuitem", { name: "Open in Editor" }));
      expect(await screen.findByText(/couldn't start your editor/i)).toBeInTheDocument();
    });

    it("leaves a deleted file out (there is nothing to open)", async () => {
      const user = userEvent.setup();
      renderPanel();
      await ready();
      await user.pointer({ keys: "[MouseRight]", target: row("src/gone.ts") });
      expect(screen.queryByRole("menuitem", { name: "Open in Editor" })).toBeNull();
    });
  });

  it("the Menu key opens a conflicted row's menu for that row alone", async () => {
    vi.mocked(getStatus).mockResolvedValue(TWO_CONFLICTS);
    const user = userEvent.setup();
    renderPanel();
    await ready();
    row("src/other.ts").focus();
    await user.keyboard("{ContextMenu}");
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(within(menu).getByRole("menuitem", { name: "Take Theirs" })).not.toHaveAttribute(
        "data-disabled",
      ),
    );
    await user.click(within(menu).getByRole("menuitem", { name: "Take Theirs" }));
    await waitFor(() =>
      expect(planTakeSide).toHaveBeenCalledWith("/r/a", ["src/other.ts"], "theirs"),
    );
  });

  it("the row menu leaves out the mergetool for a conflict it can't open", async () => {
    vi.mocked(getConflict).mockImplementation(async (_id, path) => ({
      ...conflictFile(path),
      kind: "deletedByThem",
    }));
    const user = userEvent.setup();
    renderPanel();
    await ready();
    await user.pointer({ keys: "[MouseRight]", target: row("src/merge.ts") });
    const menu = await screen.findByRole("menu");
    await waitFor(() => expect(getConflict).toHaveBeenCalledWith("/r/a", "src/merge.ts"));
    await waitFor(() =>
      expect(within(menu).queryByRole("menuitem", { name: "Open in Mergetool" })).toBeNull(),
    );
    expect(within(menu).getByRole("menuitem", { name: "Take Ours" })).toBeInTheDocument();
  });

  it("resolving a file in the Conflict View moves focus to the next conflicted row", async () => {
    resetRepoGenerations();
    vi.mocked(getStatus).mockResolvedValue(TWO_CONFLICTS);
    const client = createQueryClient();
    vi.mocked(runPlan).mockImplementation(async () => {
      vi.mocked(getStatus).mockResolvedValue({
        ...TWO_CONFLICTS,
        conflicted: [{ path: "src/other.ts", oldPath: null, kind: "conflicted" }],
      });
      invalidateRepo("/r/a", { worktree: true, generation: 2 }, client);
      return { generation: 2 };
    });
    /** The app's layout: the Changes panel in the detail region, a conflict over the graph. */
    function Shell() {
      const open = useDiffView((s) => s.open);
      const close = useDiffView((s) => s.close);
      const [, rerender] = useState(0);
      return (
        <QueryClientProvider client={client}>
          {open?.conflict && (
            <ConflictView
              key={open.path}
              tab={TAB}
              path={open.path}
              onClose={() => {
                close();
                rerender((n) => n + 1);
              }}
            />
          )}
          <aside id={DETAIL_REGION_ID}>
            <ChangesPanel tab={TAB} />
          </aside>
          <GitActionHost />
        </QueryClientProvider>
      );
    }
    const user = userEvent.setup();
    render(<Shell />);
    await ready();
    await user.click(row("src/merge.ts"));
    const view = await screen.findByTestId("conflict-view");
    const takeTheirs = within(view).getByRole("button", { name: /Take Theirs/ });
    await waitFor(() => expect(takeTheirs).toBeEnabled());
    await user.click(takeTheirs);
    await waitFor(() => expect(screen.queryByTestId("conflict-view")).not.toBeInTheDocument());
    await waitFor(() => expect(row("src/other.ts")).toHaveFocus());
  });

  it("opens a file's working-copy diff and marks its row", async () => {
    const user = userEvent.setup();
    renderPanel();
    await ready();
    await user.click(row("src/notes.txt"));
    expect(useDiffView.getState().open).toEqual({
      tabId: TAB.id,
      commitId: WIP,
      path: "src/notes.txt",
      side: "untracked",
    });
    expect(row("src/notes.txt")).toHaveAttribute("aria-current", "true");
    await user.click(row("docs/guide.md"));
    expect(useDiffView.getState().open).toMatchObject({ path: "docs/guide.md", side: "staged" });
  });

  it("disables write controls until git is ready", async () => {
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "probing",
      gitVersion: null,
      platform: "macos",
    });
    renderPanel();
    await screen.findByRole("region", { name: /Unstaged/ });
    expect(actionOf("src/app.ts", "Stage")).toBeDisabled();
    expect(actionOf("src/app.ts", "Discard")).toBeDisabled();
    expect(within(section(/Unstaged/)).getByRole("button", { name: "Stage All" })).toBeDisabled();
  });

  it("refreshes the repository from the Refresh button", async () => {
    const user = userEvent.setup();
    vi.mocked(refreshRepository).mockResolvedValue({
      repoId: "/r/a",
      generation: 3,
      graphGeneration: 1,
      refs: true,
      worktree: true,
      config: true,
    });
    renderPanel();
    await ready();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(refreshRepository).toHaveBeenCalledWith("/r/a");
  });

  it("toasts a failed refresh with git's message under Details", async () => {
    const user = userEvent.setup();
    vi.mocked(refreshRepository).mockRejectedValue({
      kind: "notARepository",
      message: "not a git repository: /r/a",
    });
    renderPanel();
    await ready();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This folder is no longer a Git repository.");
    await user.click(within(alert).getByRole("button", { name: "Details" }));
    expect(within(alert).getByText("not a git repository: /r/a")).toBeVisible();
  });

  it("says so when the working tree is clean", async () => {
    vi.mocked(getStatus).mockResolvedValue({
      ...STATUS,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      isClean: true,
    });
    renderPanel();
    expect(await screen.findByText("No changes")).toBeInTheDocument();
    // Still there for an amend that only rewords the last commit
    expect(screen.getByRole("group", { name: "Commit" })).toBeInTheDocument();
  });

  it("commits the staged files from the composer at the bottom", async () => {
    const user = userEvent.setup();
    vi.mocked(planCommit).mockResolvedValue(plan("commit"));
    renderPanel();
    await ready();
    const composer = screen.getByRole("group", { name: "Commit" });
    await user.type(within(composer).getByRole("textbox", { name: "Summary" }), "Fix");
    await user.click(within(composer).getByRole("button", { name: "Commit" }));
    await waitFor(() => expect(planCommit).toHaveBeenCalledWith("/r/a", "Fix", false));
  });

  describe("focus after a dialog-driven row action", () => {
    beforeEach(() => {
      resetRepoGenerations();
      useSettings.setState({ showCommandPreview: true });
    });

    /** `status` once the write ran; `repo-changed` (generation 2) follows it. */
    function writeLeaves(status: WorkingStatus) {
      vi.mocked(runPlan).mockImplementation(async () => {
        vi.mocked(getStatus).mockResolvedValue(status);
        return { generation: 2 };
      });
    }
    const without = (paths: string[], over: Partial<WorkingStatus> = {}): WorkingStatus => ({
      ...STATUS,
      unstaged: STATUS.unstaged.filter((e) => !paths.includes(e.path)),
      untracked: STATUS.untracked.filter((e) => !paths.includes(e.path)),
      staged: STATUS.staged.filter((e) => !paths.includes(e.path)),
      ...over,
    });
    const repoChanged = (client: ReturnType<typeof createQueryClient>) =>
      act(() => invalidateRepo("/r/a", { worktree: true, generation: 2 }, client));

    it("Space-stage, then Run in the preview: focus goes to the row now in its place", async () => {
      const user = userEvent.setup();
      const client = renderPanel();
      await ready();
      writeLeaves(
        without(["src/app.ts"], {
          staged: [...STATUS.staged, { path: "src/app.ts", oldPath: null, kind: "modified" }],
        }),
      );
      row("src/app.ts").focus();
      await user.keyboard(" ");
      const dialog = await screen.findByRole("dialog", { name: /Run this Git command/ });
      await user.keyboard("{Enter}");
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "stage"));
      // The preview stays until the list shows the write's result.
      expect(dialog).toBeInTheDocument();

      repoChanged(client);
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(row("src/gone.ts")).toHaveFocus());
      expect(within(section(/^Unstaged/)).getByRole("button", { name: /gone\.ts/ })).toBe(
        document.activeElement,
      );
    });

    it("Discard, then confirm: focus goes to the row now in its place", async () => {
      const user = userEvent.setup();
      vi.mocked(planDiscard).mockResolvedValue(
        plan("discard", { kind: "discardChanges", revert: ["src/gone.ts"], delete: [] }),
      );
      const client = renderPanel();
      await ready();
      writeLeaves(without(["src/gone.ts"]));
      row("src/gone.ts").focus();
      await user.tab();
      expect(actionOf("src/gone.ts", "Discard")).toHaveFocus();
      await user.keyboard("{Enter}");
      const dialog = await screen.findByRole("alertdialog", { name: "Discard changes?" });
      await user.click(within(dialog).getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "discard"));
      expect(dialog).toBeInTheDocument();

      repoChanged(client);
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      await waitFor(() => expect(row("src/notes.txt")).toHaveFocus());
    });

    it("the last row of a section moves focus to the nearest row of the other one", async () => {
      const user = userEvent.setup();
      const one: WorkingStatus = { ...STATUS, staged: [STATUS.staged[0] as StatusEntry] };
      vi.mocked(getStatus).mockResolvedValue(one);
      const client = renderPanel();
      await ready();
      writeLeaves({
        ...one,
        staged: [],
        unstaged: [...STATUS.unstaged, { path: "docs/guide.md", oldPath: null, kind: "modified" }],
      });
      row("docs/guide.md").focus();
      await user.keyboard(" ");
      await screen.findByRole("dialog", { name: /Run this Git command/ });
      await user.keyboard("{Enter}");
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "unstage"));

      repoChanged(client);
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      // Staged sits below Unstaged: its nearest row is Unstaged's last.
      await waitFor(() => expect(row("src/notes.txt")).toHaveFocus());
    });

    it("with nothing left to list, focus goes to the panel", async () => {
      const user = userEvent.setup();
      const one: WorkingStatus = {
        ...STATUS,
        staged: [],
        unstaged: [],
        untracked: [STATUS.untracked[0] as StatusEntry],
        conflicted: [],
      };
      vi.mocked(getStatus).mockResolvedValue(one);
      vi.mocked(planDiscard).mockResolvedValue(
        plan("discard", { kind: "discardChanges", revert: [], delete: ["src/notes.txt"] }),
      );
      const client = renderPanel();
      await screen.findByRole("region", { name: /Unstaged/ });
      await waitFor(() => expect(actionOf("src/notes.txt", "Discard")).toBeEnabled());
      writeLeaves({ ...one, untracked: [], isClean: true });
      await user.click(actionOf("src/notes.txt", "Discard"));
      const dialog = await screen.findByRole("alertdialog", { name: "Discard changes?" });
      await user.click(within(dialog).getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(runPlan).toHaveBeenCalled());

      repoChanged(client);
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      await waitFor(() =>
        expect(document.activeElement).toContainElement(screen.getByText("No changes")),
      );
      expect(document.activeElement).not.toBe(document.body);
    });
  });
});
