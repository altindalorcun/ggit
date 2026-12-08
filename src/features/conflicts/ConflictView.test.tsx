import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { DETAIL_REGION_ID } from "../../app/regions";
import type { RepoTab } from "../../app/store/tabs";
import { isWindows } from "../../design/platform";
import { Toaster, toast } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { ConflictFile } from "../../ipc/bindings/ConflictFile";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { Region } from "../../ipc/bindings/Region";
import type { TextUnavailable } from "../../ipc/bindings/TextUnavailable";
import { appInfo } from "../../ipc/commands";
import {
  cancelPlan,
  getConflict,
  getMergetoolConfig,
  getOperationState,
  getRefs,
  getStatus,
  openInEditor,
  planMergetool,
  planMarkResolved,
  planResolveHunks,
  planResolveText,
  planTakeSide,
  runPlan,
} from "../../ipc/repo";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { leaveTabDiff, useDiffView } from "../commit-detail/diffStore";
import { useNetworkOps } from "../remotes/useNetworkOps";
import { invalidateRepo } from "../repo/invalidateRepo";
import { resetRepoGenerations } from "../repo/generation";
import { useSettings } from "../settings/store";
import { ConflictView } from "./ConflictView";

vi.mock("../../ipc/repo", () => ({
  cancelPlan: vi.fn(),
  getConflict: vi.fn(),
  getMergetoolConfig: vi.fn(),
  getOperationState: vi.fn(),
  getRefs: vi.fn(),
  getStatus: vi.fn(),
  openInEditor: vi.fn(),
  planMergetool: vi.fn(),
  planTakeSide: vi.fn(),
  planMarkResolved: vi.fn(),
  planResolveHunks: vi.fn(),
  planResolveText: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));
vi.mock("../../design/platform", async (original) => ({
  ...(await original<typeof import("../../design/platform")>()),
  isWindows: vi.fn(() => false),
}));

const REPO = "/r/c";
const TAB: RepoTab = { id: `tab:${REPO}`, repoId: REPO, path: REPO, name: "c" };
const PATH = "src/greet.ts";
const OID = "a".repeat(40);

const common = (text: string): Region => ({ kind: "common", text });

const REGIONS: Region[] = [
  common("l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n"),
  {
    kind: "conflict",
    ours: "o1\n",
    base: null,
    theirs: "t1\n",
    oursLabel: "HEAD",
    theirsLabel: "feat",
  },
  common("m\n"),
  {
    kind: "conflict",
    ours: "o2\n",
    base: "b2\n",
    theirs: "t2\n",
    oursLabel: "HEAD",
    theirsLabel: "feat",
  },
  common("z\n"),
];

function fileOf(
  text: ConflictFile["text"],
  oid: string | null = OID,
  markerCount = 0,
): ConflictFile {
  const stage = { oid: "b".repeat(40), mode: 0o100644 };
  return {
    path: PATH,
    kind: "bothModified",
    base: stage,
    ours: stage,
    theirs: stage,
    worktreeOid: oid,
    text,
    markerCount,
  };
}

type RegionsText = Extract<ConflictFile["text"], { kind: "regions" }>;

const regionsText = (extra: Partial<RegionsText> = {}): RegionsText => ({
  kind: "regions",
  eol: "lf",
  regions: REGIONS,
  markerSize: 7,
  oursNoFinalNewline: false,
  theirsNoFinalNewline: false,
  ...extra,
});

/** REGIONS on disk: three marker lines for conflict 1, four (with base) for conflict 2. */
const REGIONS_MARKERS = 7;

const regionsFile = (oid: string | null = OID) => fileOf(regionsText(), oid, REGIONS_MARKERS);
const unavailableFile = (reason: TextUnavailable) => fileOf({ kind: "unavailable", reason });

const plan = (id: string): OpPlanView => ({
  planId: id,
  commands: [{ args: ["add", "-A", "--", PATH], stdinPreview: null }],
  risky: null,
});

let client: QueryClient;
let unmountView: () => void = () => {};

function cleanupView() {
  unmountView();
  act(() => toast.dismiss());
}

function renderView(onClose = vi.fn()) {
  client = createQueryClient();
  ({ unmount: unmountView } = render(
    <QueryClientProvider client={client}>
      <ConflictView tab={TAB} path={PATH} onClose={onClose} />
      <GitActionHost />
      <Toaster dismissLabel="Dismiss" />
    </QueryClientProvider>,
  ));
  return onClose;
}

const group = (name: string) => screen.getByRole("group", { name });

async function loaded() {
  await screen.findByRole("group", { name: "Conflict 1 of 2" });
  await waitFor(() => expect(screen.getByRole("button", { name: /Take Ours/ })).toBeEnabled());
}

describe("ConflictView", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    resetRepoGenerations();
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
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [{ path: PATH, oldPath: null, kind: "modified" }],
      needsIndexRefresh: false,
      isClean: false,
    });
    vi.mocked(getConflict).mockReset();
    vi.mocked(getConflict).mockResolvedValue(regionsFile());
    vi.mocked(getOperationState).mockReset();
    vi.mocked(getOperationState).mockResolvedValue({
      operation: "merging",
      ours: { name: "main", summary: "Ship it" },
      theirs: { name: "feature", summary: "Add greeting" },
      mergeMessage: null,
    });
    for (const fn of [planTakeSide, planMarkResolved, planResolveHunks, planResolveText]) {
      vi.mocked(fn).mockReset();
      vi.mocked(fn).mockResolvedValue(plan("p"));
    }
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
    vi.mocked(getRefs).mockResolvedValue({
      head: { kind: "branch", name: "main", target: OID },
      local: [],
      remotes: [],
      tags: [],
      stashes: [],
      operation: "merging",
      conflictedCount: 1,
    });
    vi.mocked(getMergetoolConfig).mockReset();
    vi.mocked(getMergetoolConfig).mockResolvedValue({ tool: "meld", gui: false });
    vi.mocked(planMergetool).mockReset();
    vi.mocked(planMergetool).mockResolvedValue({
      planId: "mt",
      commands: [{ args: ["mergetool", "--no-prompt", "--", PATH], stdinPreview: null }],
      risky: null,
    });
    vi.mocked(openInEditor).mockReset();
    vi.mocked(openInEditor).mockResolvedValue(undefined);
    vi.mocked(cancelPlan).mockReset();
    vi.mocked(cancelPlan).mockResolvedValue(undefined);
    useNetworkOps.setState({ ops: {} });
    useDiffView.setState({ open: null, guard: null });
  });

  afterEach(() => {
    act(() => toast.dismiss());
  });

  it("shows the path, the kind and one labelled group per conflict", async () => {
    renderView();
    await loaded();
    expect(screen.getByRole("heading", { name: /greet\.ts/ })).toBeInTheDocument();
    expect(screen.getByText("Both modified")).toBeInTheDocument();
    expect(screen.getAllByRole("group", { name: /^Conflict \d of 2$/ })).toHaveLength(2);
    for (const name of ["Conflict 1 of 2", "Conflict 2 of 2"]) {
      for (const choice of ["Use Ours", "Use Theirs", "Use Both"]) {
        expect(within(group(name)).getByRole("button", { name: choice })).toHaveAttribute(
          "aria-pressed",
          "false",
        );
      }
    }
  });

  it("collapses long common runs to three lines around each conflict", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    // l1..l8 lead the file: only l6..l8 show before conflict 1.
    expect(screen.queryByText("l5")).not.toBeInTheDocument();
    expect(screen.getByText("l6")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "5 unchanged lines" }));
    expect(screen.getByText("l1")).toBeInTheDocument();
  });

  it("enables Save once every conflict has a choice, then resolves with them and expected", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    const save = screen.getByRole("button", { name: "Save and Mark Resolved" });
    expect(save).toBeDisabled();
    expect(screen.getByText("0 of 2 chosen")).toBeInTheDocument();

    await user.click(within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Ours" }));
    expect(
      within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Ours" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("1 of 2 chosen")).toBeInTheDocument();
    expect(save).toBeDisabled();

    await user.click(within(group("Conflict 2 of 2")).getByRole("button", { name: "Use Both" }));
    expect(screen.getByText("2 of 2 chosen")).toBeInTheDocument();
    expect(save).toBeEnabled();
    await user.click(save);
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith(REPO, "p"));
    expect(planResolveHunks).toHaveBeenCalledWith(REPO, PATH, ["ours", "both"], OID);
  });

  it("Take Ours resolves the whole file with our side", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    await user.click(screen.getByRole("button", { name: /Take Ours/ }));
    await waitFor(() => expect(planTakeSide).toHaveBeenCalledWith(REPO, [PATH], "ours"));
    await user.click(screen.getByRole("button", { name: /Take Theirs/ }));
    await waitFor(() => expect(planTakeSide).toHaveBeenCalledWith(REPO, [PATH], "theirs"));
  });

  it("labels the sides from the operation, escaped, else from the markers", async () => {
    vi.mocked(getOperationState).mockResolvedValue({
      operation: "merging",
      ours: { name: "ma‮in", summary: "Ship​it" },
      theirs: null,
      mergeMessage: null,
    });
    renderView();
    await loaded();
    const takeOurs = screen.getByRole("button", { name: /Take Ours/ });
    await waitFor(() => expect(takeOurs).toHaveTextContent("ma\\u202ein"));
    expect(takeOurs.textContent).not.toContain("‮");
    // Theirs has no operation label: the marker label stands in.
    expect(screen.getByRole("button", { name: /Take Theirs/ })).toHaveTextContent("feat");

    act(() => takeOurs.focus());
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Ship\\u200bit");
  });

  it("Edit Result prefills the composed text and saves the textarea's text", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    await user.click(within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Theirs" }));
    await user.click(screen.getByRole("button", { name: "Edit Result" }));
    const editor = screen.getByRole("textbox", { name: `Result for ${PATH}` });
    // Conflict 2 is still unchosen: it keeps its markers.
    expect(editor).toHaveValue(
      "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nt1\nm\n<<<<<<< HEAD\no2\n|||||||\nb2\n=======\nt2\n>>>>>>> feat\nz\n",
    );
    expect(screen.queryByRole("group", { name: "Conflict 1 of 2" })).not.toBeInTheDocument();

    fireEvent.change(editor, { target: { value: "resolved\n" } });
    const save = screen.getByRole("button", { name: "Save and Mark Resolved" });
    expect(save).toBeEnabled();
    await user.click(save);
    await waitFor(() =>
      expect(planResolveText).toHaveBeenCalledWith(REPO, PATH, "resolved\n", OID),
    );
  });

  it("moves focus into the editor on Edit Result and back to it on Back to Choices", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    expect(screen.getByRole("button", { name: "Edit Result" })).not.toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Edit Result" }));
    const editor = screen.getByRole("textbox", { name: `Result for ${PATH}` });
    expect(editor).toHaveFocus();
    expect((editor as HTMLTextAreaElement).selectionStart).toBe(0);
    await user.click(screen.getByRole("button", { name: "Back to Choices" }));
    expect(await screen.findByRole("button", { name: "Edit Result" })).toHaveFocus();
  });

  it("offers no result editor for a file that mixes line endings, and says why", async () => {
    const user = userEvent.setup();
    vi.mocked(getConflict).mockResolvedValue(
      fileOf(regionsText({ eol: "mixed" }), OID, REGIONS_MARKERS),
    );
    renderView();
    await loaded();
    const edit = screen.getByRole("button", { name: "Edit Result" });
    expect(edit).toBeDisabled();
    expect(edit).toHaveAccessibleDescription(
      "This file mixes line endings, so it can't be edited by hand here. Choose a side for each conflict or for the whole file instead.",
    );
    await user.click(edit);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    // Choosing per conflict still works.
    await user.click(within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Ours" }));
    await user.click(within(group("Conflict 2 of 2")).getByRole("button", { name: "Use Ours" }));
    await user.click(screen.getByRole("button", { name: "Save and Mark Resolved" }));
    await waitFor(() =>
      expect(planResolveHunks).toHaveBeenCalledWith(REPO, PATH, ["ours", "ours"], OID),
    );
  });

  it("other files keep the result editor, without the mixed-endings hint", async () => {
    renderView();
    await loaded();
    expect(screen.getByRole("button", { name: "Edit Result" })).toBeEnabled();
    expect(screen.queryByText(/mixes line endings/)).not.toBeInTheDocument();
  });

  it("steps the side passed over back by colour, not opacity", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    const card = group("Conflict 1 of 2");
    await user.click(within(card).getByRole("button", { name: "Use Ours" }));
    const theirs = card.querySelector<HTMLElement>('[data-side="theirs"]');
    const ours = card.querySelector<HTMLElement>('[data-side="ours"]');
    expect(theirs).toHaveAttribute("data-state", "passed");
    expect(ours).toHaveAttribute("data-state", "chosen");
    // No opacity on the column or anything holding text in it (AA for its secondary text).
    for (const el of [theirs, ...(theirs?.querySelectorAll<HTMLElement>("*") ?? [])]) {
      if (el && el.getAttribute("aria-hidden") !== "true") expect(el.style.opacity).toBe("");
    }
  });

  it("asks before leaving the editor with unsaved text", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    await user.click(screen.getByRole("button", { name: "Edit Result" }));
    // Untouched: leaves without asking.
    await user.click(screen.getByRole("button", { name: "Back to Choices" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit Result" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "mine\n" } });
    await user.click(screen.getByRole("button", { name: "Back to Choices" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("textbox")).toHaveValue("mine\n");
    await user.click(screen.getByRole("button", { name: "Back to Choices" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard Edits" }),
    );
    expect(await screen.findByRole("group", { name: "Conflict 1 of 2" })).toBeInTheDocument();
  });

  it("resets the choices and says so when the file changes on disk", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    await user.click(within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Ours" }));
    expect(screen.getByText("1 of 2 chosen")).toBeInTheDocument();

    vi.mocked(getConflict).mockResolvedValue(regionsFile("c".repeat(40)));
    await act(() => client.invalidateQueries({ queryKey: ["conflict", REPO] }));
    expect(
      await screen.findByText("The file changed on disk and was reloaded"),
    ).toBeInTheDocument();
    expect(screen.getByText("0 of 2 chosen")).toBeInTheDocument();
    expect(
      within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Ours" }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps the choices when a refetch brings the same file", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    await user.click(within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Ours" }));
    await act(() => client.invalidateQueries({ queryKey: ["conflict", REPO] }));
    expect(screen.getByText("1 of 2 chosen")).toBeInTheDocument();
    expect(screen.queryByText("The file changed on disk and was reloaded")).not.toBeInTheDocument();
  });

  it("a conflictChanged write resets the choices and shows the note instead of a toast", async () => {
    const user = userEvent.setup();
    vi.mocked(planResolveHunks).mockRejectedValueOnce({ kind: "conflictChanged", message: "" });
    renderView();
    await loaded();
    await user.click(within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Ours" }));
    await user.click(within(group("Conflict 2 of 2")).getByRole("button", { name: "Use Theirs" }));
    await user.click(screen.getByRole("button", { name: "Save and Mark Resolved" }));
    expect(
      await screen.findByText("The file changed on disk and was reloaded"),
    ).toBeInTheDocument();
    expect(screen.getByText("0 of 2 chosen")).toBeInTheDocument();
    expect(screen.queryByText("This file changed since it was shown. Review it again.")).toBeNull();
    await waitFor(() => expect(getConflict).toHaveBeenCalledTimes(2));
  });

  it("a binary file gets only the whole-file actions", async () => {
    vi.mocked(getConflict).mockResolvedValue(unavailableFile("binary"));
    renderView();
    expect(await screen.findByText("Binary file")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Take Ours/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Take Theirs/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark Resolved" })).toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use Ours" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Save and Mark Resolved" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit Result" })).not.toBeInTheDocument();
  });

  it("a submodule gets no actions, only where to resolve it", async () => {
    vi.mocked(getConflict).mockResolvedValue(unavailableFile("submodule"));
    renderView();
    expect(
      await screen.findByText("Resolve submodule conflicts in a terminal"),
    ).toBeInTheDocument();
    // Only the back button is left.
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Back to graph",
    ]);
  });

  it("Mark Resolved asks first while conflict markers remain", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    await user.click(screen.getByRole("button", { name: "Mark Resolved" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      `${PATH} still has 7 conflict markers. Mark it resolved anyway?`,
    );
    expect(planMarkResolved).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Mark Resolved" }));
    await waitFor(() => expect(planMarkResolved).toHaveBeenCalledWith(REPO, [PATH]));
  });

  it("Mark Resolved without markers runs straight away", async () => {
    const user = userEvent.setup();
    vi.mocked(getConflict).mockResolvedValue(unavailableFile("noMarkers"));
    renderView();
    await user.click(await screen.findByRole("button", { name: "Mark Resolved" }));
    await waitFor(() => expect(planMarkResolved).toHaveBeenCalledWith(REPO, [PATH]));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("Esc closes, and closing gives focus back to what opened it", async () => {
    const onClose = vi.fn();
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <QueryClientProvider client={createQueryClient()}>
          <button type="button" onClick={() => setOpen(true)}>
            Opener
          </button>
          {open && (
            <ConflictView
              tab={TAB}
              path={PATH}
              onClose={() => {
                onClose();
                setOpen(false);
              }}
            />
          )}
        </QueryClientProvider>
      );
    }
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByRole("button", { name: "Opener" }));
    await screen.findByRole("group", { name: "Conflict 1 of 2" });
    expect(screen.getByTestId("conflict-view")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("conflict-view")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Opener" })).toHaveFocus();
  });

  it("closes after a successful write and focuses the next conflicted file's row", async () => {
    const user = userEvent.setup();
    const OTHER = "src/zz.ts";
    vi.mocked(getStatus).mockResolvedValue({
      head: { kind: "branch", name: "main", target: null },
      upstream: null,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [
        { path: PATH, oldPath: null, kind: "modified" },
        { path: OTHER, oldPath: null, kind: "modified" },
      ],
      needsIndexRefresh: false,
      isClean: false,
    });
    vi.mocked(runPlan).mockImplementation(async () => {
      invalidateRepo(REPO, { worktree: true, generation: 2 }, client);
      return { generation: 2 };
    });
    const onClose = vi.fn();
    client = createQueryClient();
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <QueryClientProvider client={client}>
          <aside id={DETAIL_REGION_ID}>
            <ul aria-label="Conflicts">
              <li data-key={OTHER}>
                <button type="button">zz.ts</button>
              </li>
            </ul>
          </aside>
          {open && (
            <ConflictView
              tab={TAB}
              path={PATH}
              onClose={() => {
                onClose();
                setOpen(false);
              }}
            />
          )}
        </QueryClientProvider>
      );
    }
    render(<Host />);
    await loaded();
    await user.click(screen.getByRole("button", { name: /Take Theirs/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "zz.ts" })).toHaveFocus();
  });

  describe("conflict markers are never staged without asking", () => {
    it("Save of an edited result that still has markers asks first, counting them", async () => {
      const user = userEvent.setup();
      renderView();
      await loaded();
      await user.click(within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Ours" }));
      await user.click(screen.getByRole("button", { name: "Edit Result" }));
      // Conflict 2 is unchosen: its four marker lines are in the prefill.
      await user.click(screen.getByRole("button", { name: "Save and Mark Resolved" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent(
        `${PATH} still has 4 conflict markers. Mark it resolved anyway?`,
      );
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(planResolveText).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "Save and Mark Resolved" }));
      await user.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: "Save and Mark Resolved",
        }),
      );
      await waitFor(() => expect(planResolveText).toHaveBeenCalledTimes(1));
      expect(vi.mocked(planResolveText).mock.calls[0][2]).toContain("<<<<<<< HEAD\n");
    });

    it("Save of an edited result without markers runs straight away", async () => {
      const user = userEvent.setup();
      renderView();
      await loaded();
      await user.click(screen.getByRole("button", { name: "Edit Result" }));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "done\n=======x\n" } });
      await user.click(screen.getByRole("button", { name: "Save and Mark Resolved" }));
      await waitFor(() =>
        expect(planResolveText).toHaveBeenCalledWith(REPO, PATH, "done\n=======x\n", OID),
      );
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });

    it("uses the path's marker size for the prefill and the check", async () => {
      const user = userEvent.setup();
      vi.mocked(getConflict).mockResolvedValue(
        fileOf(regionsText({ markerSize: 10 }), OID, REGIONS_MARKERS),
      );
      renderView();
      await loaded();
      await user.click(screen.getByRole("button", { name: "Edit Result" }));
      const editor = screen.getByRole("textbox");
      expect(editor).toHaveValue(
        "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n<<<<<<<<<< HEAD\no1\n==========\nt1\n>>>>>>>>>> feat\n" +
          "m\n<<<<<<<<<< HEAD\no2\n||||||||||\nb2\n==========\nt2\n>>>>>>>>>> feat\nz\n",
      );
      // Seven-character runs are content for this path.
      fireEvent.change(editor, { target: { value: "Title\n=======\n" } });
      await user.click(screen.getByRole("button", { name: "Save and Mark Resolved" }));
      await waitFor(() =>
        expect(planResolveText).toHaveBeenCalledWith(REPO, PATH, "Title\n=======\n", OID),
      );
    });

    it("Mark Resolved on a file with malformed markers asks first", async () => {
      const user = userEvent.setup();
      vi.mocked(getConflict).mockResolvedValue(
        fileOf({ kind: "unavailable", reason: "malformed" }, OID, 1),
      );
      renderView();
      await user.click(await screen.findByRole("button", { name: "Mark Resolved" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent(
        `${PATH} still has 1 conflict marker. Mark it resolved anyway?`,
      );
      expect(planMarkResolved).not.toHaveBeenCalled();
    });

    it("Save without edits sends what Save by choices would write, final newline and all", async () => {
      const user = userEvent.setup();
      // The file ends in conflict 2; our stage has no final newline (git added one).
      vi.mocked(getConflict).mockResolvedValue(
        fileOf(regionsText({ regions: REGIONS.slice(0, 4), oursNoFinalNewline: true }), OID, 7),
      );
      renderView();
      await loaded();
      for (const name of ["Conflict 1 of 2", "Conflict 2 of 2"]) {
        await user.click(within(group(name)).getByRole("button", { name: "Use Ours" }));
      }
      await user.click(screen.getByRole("button", { name: "Edit Result" }));
      expect(screen.getByRole("textbox")).toHaveValue("l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\no1\nm\no2");
      await user.click(screen.getByRole("button", { name: "Save and Mark Resolved" }));
      await waitFor(() =>
        expect(planResolveText).toHaveBeenCalledWith(
          REPO,
          PATH,
          "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\no1\nm\no2",
          OID,
        ),
      );
    });
  });

  describe("an edited result is never lost without asking", () => {
    async function typed(user: ReturnType<typeof userEvent.setup>) {
      await loaded();
      await user.click(screen.getByRole("button", { name: "Edit Result" }));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "mine\n" } });
    }

    it("Take Ours asks first, saying the text is lost; Cancel keeps it", async () => {
      const user = userEvent.setup();
      renderView();
      await typed(user);
      await user.click(screen.getByRole("button", { name: /Take Ours/ }));
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent("Discard your edits?");
      expect(dialog).toHaveTextContent("What you typed in the result will be lost.");
      expect(dialog).not.toHaveTextContent("goes back to your choices");
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(planTakeSide).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox")).toHaveValue("mine\n");

      await user.click(screen.getByRole("button", { name: /Take Ours/ }));
      await user.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: "Discard Edits",
        }),
      );
      await waitFor(() => expect(planTakeSide).toHaveBeenCalledWith(REPO, [PATH], "ours"));
    });

    it("Mark Resolved asks to discard the edits, then about the markers on disk", async () => {
      const user = userEvent.setup();
      renderView();
      await typed(user);
      await user.click(screen.getByRole("button", { name: "Mark Resolved" }));
      await user.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: "Discard Edits",
        }),
      );
      const markers = await screen.findByRole("alertdialog", { name: /still has 7 conflict/ });
      expect(planMarkResolved).not.toHaveBeenCalled();
      await user.click(within(markers).getByRole("button", { name: "Mark Resolved" }));
      await waitFor(() => expect(planMarkResolved).toHaveBeenCalledWith(REPO, [PATH]));
    });

    it("Esc asks before closing, without saying the result goes back to the choices", async () => {
      const user = userEvent.setup();
      const onClose = renderView();
      await typed(user);
      act(() => screen.getByTestId("conflict-view").focus());
      await user.keyboard("{Escape}");
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent("What you typed in the result will be lost.");
      expect(onClose).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole("button", { name: "Discard Edits" }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });

    it("opening another file, closing, or leaving the tab asks through the diff store", async () => {
      const user = userEvent.setup();
      const target = { tabId: TAB.id, commitId: "WIP", path: PATH, conflict: true as const };
      act(() => useDiffView.setState({ open: target, guard: null }));
      renderView(vi.fn(() => useDiffView.getState().close()));
      await typed(user);

      const other = { ...target, path: "src/other.ts" };
      act(() => useDiffView.getState().openDiff(other));
      const dialog = await screen.findByRole("alertdialog");
      expect(useDiffView.getState().open).toBe(target);
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(useDiffView.getState().open).toBe(target);

      let left = false;
      act(() => leaveTabDiff(TAB.id, () => (left = true)));
      await user.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: "Discard Edits",
        }),
      );
      expect(left).toBe(true);
    });

    it("the store's close (a tab or commit switch) asks too, and goes once agreed", async () => {
      const user = userEvent.setup();
      const target = { tabId: TAB.id, commitId: "WIP", path: PATH, conflict: true as const };
      act(() => useDiffView.setState({ open: target, guard: null }));
      renderView(vi.fn(() => useDiffView.getState().close()));
      await typed(user);
      act(() => useDiffView.getState().close());
      const dialog = await screen.findByRole("alertdialog");
      expect(useDiffView.getState().open).toBe(target);
      await user.click(within(dialog).getByRole("button", { name: "Discard Edits" }));
      expect(useDiffView.getState().open).toBeNull();
    });

    it("drops its guard once the text is back to the prefill or saved", async () => {
      const user = userEvent.setup();
      renderView();
      await loaded();
      await user.click(screen.getByRole("button", { name: "Edit Result" }));
      const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
      const prefill = editor.value;
      fireEvent.change(editor, { target: { value: "mine\n" } });
      expect(useDiffView.getState().guard).not.toBeNull();
      fireEvent.change(editor, { target: { value: prefill } });
      expect(useDiffView.getState().guard).toBeNull();
    });
  });

  it("closes when the file is no longer conflicted (resolved elsewhere)", async () => {
    const onClose = renderView();
    await loaded();
    vi.mocked(getConflict).mockRejectedValue({ kind: "notConflicted", message: "resolved" });
    await act(() => client.invalidateQueries({ queryKey: ["conflict", REPO] }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("keeps focus in the view when a reload takes the result editor away", async () => {
    const user = userEvent.setup();
    renderView();
    await loaded();
    await user.click(screen.getByRole("button", { name: "Edit Result" }));
    act(() => screen.getByRole("textbox").focus());
    vi.mocked(getConflict).mockResolvedValue(regionsFile("c".repeat(40)));
    await act(() => client.invalidateQueries({ queryKey: ["conflict", REPO] }));
    await screen.findByText("The file changed on disk and was reloaded");
    await waitFor(() =>
      expect(
        within(group("Conflict 1 of 2")).getByRole("button", { name: "Use Ours" }),
      ).toHaveFocus(),
    );
  });

  describe("external mergetool", () => {
    const mergetoolButton = () => screen.getByRole("button", { name: "Open in Mergetool" });

    it("is offered for both-modified and both-added files only", async () => {
      renderView();
      await loaded();
      await waitFor(() => expect(mergetoolButton()).not.toHaveAttribute("aria-disabled"));
      cleanupView();

      vi.mocked(getConflict).mockResolvedValue({ ...regionsFile(), kind: "bothAdded" });
      renderView();
      await loaded();
      expect(mergetoolButton()).toBeInTheDocument();
      cleanupView();

      vi.mocked(getConflict).mockResolvedValue({
        ...unavailableFile("noMarkers"),
        kind: "deletedByUs",
      });
      renderView();
      await screen.findByRole("button", { name: /Take Ours/ });
      expect(screen.queryByRole("button", { name: "Open in Mergetool" })).toBeNull();
      // A side deleted the file: there may be nothing in the working tree to open.
      expect(screen.queryByRole("button", { name: "Open in Editor" })).toBeNull();
    });

    it("is disabled without a configured tool, saying how to set one", async () => {
      vi.mocked(getMergetoolConfig).mockResolvedValue({ tool: null, gui: false });
      const user = userEvent.setup();
      renderView();
      await loaded();
      await waitFor(() => expect(mergetoolButton()).toHaveAttribute("aria-disabled", "true"));
      act(() => mergetoolButton().focus());
      expect(await screen.findByRole("tooltip")).toHaveTextContent(
        "Set merge.tool in your git config to use an external mergetool",
      );
      await user.click(mergetoolButton());
      expect(planMergetool).not.toHaveBeenCalled();
    });

    it("is enabled by a tool picked in Settings, with no git config, and runs that tool", async () => {
      vi.mocked(getMergetoolConfig).mockResolvedValue({ tool: null, gui: false });
      useSettings.setState({ mergetool: "meld" });
      try {
        const user = userEvent.setup();
        renderView();
        await loaded();
        await waitFor(() => expect(mergetoolButton()).not.toHaveAttribute("aria-disabled"));
        await user.click(mergetoolButton());
        await waitFor(() => expect(planMergetool).toHaveBeenCalledWith(REPO, PATH, "meld"));
      } finally {
        useSettings.setState({ mergetool: "gitConfig" });
      }
    });

    it("Open in Editor opens the file with the editor setting", async () => {
      useSettings.setState({ editorCommand: "code --wait" });
      try {
        const user = userEvent.setup();
        renderView();
        await loaded();
        await user.click(screen.getByRole("button", { name: "Open in Editor" }));
        expect(openInEditor).toHaveBeenCalledWith(REPO, PATH, "code --wait");
      } finally {
        useSettings.setState({ editorCommand: "" });
      }
    });

    it("is disabled on Windows, where Cancel couldn't stop it yet, saying so", async () => {
      vi.mocked(isWindows).mockReturnValue(true);
      try {
        const user = userEvent.setup();
        renderView();
        await loaded();
        await waitFor(() => expect(mergetoolButton()).toHaveAttribute("aria-disabled", "true"));
        act(() => mergetoolButton().focus());
        expect(await screen.findByRole("tooltip")).toHaveTextContent(
          "The external mergetool isn't supported on Windows yet",
        );
        await user.click(mergetoolButton());
        expect(planMergetool).not.toHaveBeenCalled();
      } finally {
        vi.mocked(isWindows).mockReturnValue(false);
      }
    });

    it("waits for the tool (named, escaped) with Cancel, which stops waiting", async () => {
      vi.mocked(getMergetoolConfig).mockResolvedValue({ tool: "me\u202eld", gui: false });
      let fail: (e: unknown) => void = () => {};
      vi.mocked(runPlan).mockImplementation(
        () =>
          new Promise((_, reject) => {
            fail = reject;
          }),
      );
      const user = userEvent.setup();
      const onClose = renderView();
      await loaded();
      await waitFor(() => expect(mergetoolButton()).not.toHaveAttribute("aria-disabled"));
      await user.click(mergetoolButton());
      await waitFor(() => expect(planMergetool).toHaveBeenCalledWith(REPO, PATH, null));
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith(REPO, "mt"));

      const waiting = await screen.findByText("Waiting for me\\u202eld…");
      expect(waiting.textContent).not.toContain("\u202e");
      // Other writes wait for the tool.
      expect(screen.getByRole("button", { name: /Take Ours/ })).toBeDisabled();

      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(cancelPlan).toHaveBeenCalledWith("mt");
      act(() => fail({ kind: "cancelled", message: "" }));
      await waitFor(() => expect(screen.queryByText(/Waiting for/)).not.toBeInTheDocument());
      expect(await screen.findByText("Stopped waiting for the mergetool")).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("closes once the tool resolved the file", async () => {
      vi.mocked(runPlan).mockImplementation(async () => {
        invalidateRepo(REPO, { worktree: true, generation: 2 }, client);
        return { generation: 2 };
      });
      const user = userEvent.setup();
      const onClose = renderView();
      await loaded();
      await waitFor(() => expect(mergetoolButton()).not.toHaveAttribute("aria-disabled"));
      await user.click(mergetoolButton());
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });
  });
});
