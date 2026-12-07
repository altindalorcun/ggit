import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../../app/queryClient";
import { tabIdFor, useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { PracticeFacts } from "../../ipc/bindings/PracticeFacts";
import { useActionDialogs } from "../actions/dialogs";
import { useCommandLog } from "../command-log/store";
import { useSettings } from "../settings/store";
import { useRepoDialogs } from "../welcome/repoDialogs";

const repo = vi.hoisted(() => ({
  getPracticeFacts: vi.fn(),
  openInEditor: vi.fn(),
  revealInFolder: vi.fn(),
  openRepository: vi.fn(),
  closeRepository: vi.fn(),
}));
vi.mock("../../ipc/repo", () => repo);
vi.mock("../../ipc/events", () => ({ onRepoChanged: vi.fn(async () => () => undefined) }));
const launch = vi.hoisted(() => ({
  launchTutorial: vi.fn(async () => undefined),
  endTutorial: vi.fn(async () => undefined),
  restartTutorial: vi.fn(async () => undefined),
}));
vi.mock("./launch", () => launch);

import { summaryFor } from "../../test/summary";
import { applyFacts, useTutorial } from "./store";
import { findTarget, MISSION_TARGETS } from "./targets";
import { TutorialPanel } from "./TutorialPanel";

const PRACTICE = {
  id: "11111111-1111-4111-8111-111111111111",
  projectDir: "/data/practice/x/project",
  remoteDir: "/data/practice/x/remote.git",
};
const A = "a".repeat(40);
const B = "b".repeat(40);
const PRACTICE_TAB: RepoTab = {
  id: tabIdFor(PRACTICE.projectDir),
  repoId: "practice-repo",
  path: PRACTICE.projectDir,
  name: "project",
};
const OTHER_TAB: RepoTab = {
  id: tabIdFor("/r/other"),
  repoId: "/r/other",
  path: "/r/other",
  name: "other",
};
const FULL_CONTEXT = {
  baseBranch: "main",
  featureBranch: "feature",
  featureTipAtBranch: A,
  baseTipBeforeMerge: A,
  conflictBaseOid: B,
};

function facts(over: Partial<PracticeFacts> = {}): PracticeFacts {
  return {
    exists: true,
    isRepository: true,
    seedChanged: false,
    seedStaged: false,
    head: { branch: "main", oid: null, parents: [], subject: null },
    branches: [],
    operation: "none",
    conflicted: [],
    featureVsBase: null,
    remoteConfigured: null,
    remoteBaseOid: null,
    ...over,
  };
}

let current: PracticeFacts = facts();

function renderPanel() {
  return render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <TutorialPanel />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

/** New facts from the backend, as a repo-changed event would bring them. */
async function flip(next: PracticeFacts) {
  current = next;
  await act(() => queryClient.invalidateQueries({ queryKey: ["practice"] }));
}

function start(mission: number, extra: Partial<ReturnType<typeof useTutorial.getState>> = {}) {
  useTutorial.setState({
    status: "active",
    practice: PRACTICE,
    mission,
    explaining: false,
    context: mission >= 4 ? FULL_CONTEXT : {},
    collapsed: false,
    firstLaunchSeen: true,
    ...extra,
  });
}

describe("TutorialPanel", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    localStorage.clear();
    applyFacts(undefined);
    current = facts({ isRepository: false });
    repo.getPracticeFacts.mockImplementation(async () => current);
    repo.openInEditor.mockResolvedValue(undefined);
    repo.revealInFolder.mockResolvedValue(undefined);
    useTabs.setState({ tabs: [], activeId: null, restoring: false, newTab: null });
    useRepoDialogs.setState({ current: null });
    useActionDialogs.setState({ current: null });
    useCommandLog.setState({ open: false });
    useTutorial.setState({ status: "notStarted", practice: null, mission: 0, explaining: false });
  });

  it("shows nothing before the Tutorial starts", () => {
    renderPanel();
    expect(screen.queryByRole("complementary", { name: "Tutorial" })).toBeNull();
  });

  it("Mission 1 offers New Repository… with the practice folder filled in", async () => {
    const user = userEvent.setup();
    start(0);
    renderPanel();
    const panel = screen.getByRole("complementary", { name: "Tutorial" });
    expect(within(panel).getByText("Mission 1 of 11")).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "New Repository…" }));
    expect(useRepoDialogs.getState().current).toEqual({
      kind: "init",
      fromNewTab: false,
      initialDir: PRACTICE.projectDir,
    });
  });

  it("explains a completed Mission with its terminal command, then moves on with Next", async () => {
    const user = userEvent.setup();
    start(0);
    renderPanel();
    await waitFor(() => expect(repo.getPracticeFacts).toHaveBeenCalled());
    await flip(facts({ isRepository: true }));
    expect(await screen.findByText("What happened")).toBeInTheDocument();
    expect(screen.getByText("git init")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Mission complete: Create a repository");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("Mission 2 of 11")).toBeInTheDocument();
  });

  it("the Command Log link opens the dock", async () => {
    const user = userEvent.setup();
    start(0, { explaining: true });
    renderPanel();
    await user.click(
      screen.getByRole("button", { name: "See the exact commands in the Command Log" }),
    );
    expect(useCommandLog.getState().open).toBe(true);
  });

  it("Edit a file opens hello.txt in the editor and shows it in the file manager", async () => {
    const user = userEvent.setup();
    useSettings.setState({ editorCommand: "code -w" });
    useTabs.setState({ tabs: [PRACTICE_TAB], activeId: PRACTICE_TAB.id });
    current = facts();
    start(1);
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Open hello.txt" }));
    expect(repo.openInEditor).toHaveBeenCalledWith("practice-repo", "hello.txt", "code -w");
    await user.click(screen.getByRole("button", { name: /^Show in (Finder|Files)$/ }));
    expect(repo.revealInFolder).toHaveBeenCalledWith("practice-repo", "hello.txt");
  });

  it("Connect a remote opens Add Remote with origin and the practice remote filled in", async () => {
    const user = userEvent.setup();
    useTabs.setState({ tabs: [PRACTICE_TAB], activeId: PRACTICE_TAB.id });
    current = facts({ head: { branch: "main", oid: A, parents: [], subject: "x" } });
    start(9);
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Add Remote…" }));
    expect(useActionDialogs.getState().current).toEqual({
      tabId: PRACTICE_TAB.id,
      dialog: { kind: "addRemote", initial: { name: "origin", url: PRACTICE.remoteDir } },
    });
  });

  it("an aborted conflict merge shows the merge-again hint", async () => {
    useTabs.setState({ tabs: [PRACTICE_TAB], activeId: PRACTICE_TAB.id });
    current = facts({
      head: { branch: "main", oid: B, parents: [A], subject: "x" },
      branches: [
        { name: "main", oid: B },
        { name: "feature", oid: A },
      ],
    });
    start(8);
    renderPanel();
    expect(await screen.findByText(/The merge was aborted/)).toBeInTheDocument();
    expect(screen.getByText("Mission 9 of 11")).toBeInTheDocument();
  });

  it("a missing practice folder offers Start Over", async () => {
    const user = userEvent.setup();
    current = facts({ exists: false, isRepository: false });
    start(4);
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Start Over" }));
    expect(launch.restartTutorial).toHaveBeenCalledTimes(1);
  });

  it("End Tutorial asks first, then ends it", async () => {
    const user = userEvent.setup();
    start(2);
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Tutorial options" }));
    await user.click(await screen.findByRole("menuitem", { name: "End Tutorial" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText("Your Practice Repository will be deleted."),
    ).toBeInTheDocument();
    expect(launch.endTutorial).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "End Tutorial" }));
    expect(launch.endTutorial).toHaveBeenCalledTimes(1);
  });

  it("collapses to a pill on another tab, and Return to Practice goes back", async () => {
    const user = userEvent.setup();
    useTabs.setState({ tabs: [PRACTICE_TAB, OTHER_TAB], activeId: OTHER_TAB.id });
    current = facts();
    start(1);
    renderPanel();
    expect(screen.getByText("Tutorial · 2/11")).toBeInTheDocument();
    expect(screen.queryByText("Mission 2 of 11")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Return to Practice" }));
    expect(useTabs.getState().activeId).toBe(PRACTICE_TAB.id);
    expect(screen.getByText("Mission 2 of 11")).toBeInTheDocument();
  });

  it("the chevron collapses it to a pill and the pill expands it again", async () => {
    const user = userEvent.setup();
    start(2);
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Collapse Tutorial" }));
    expect(useTutorial.getState().collapsed).toBe(true);
    const pill = screen.getByRole("button", { name: /Tutorial · 3\/11/ });
    await user.click(pill);
    expect(useTutorial.getState().collapsed).toBe(false);
    expect(screen.getByText("Mission 3 of 11")).toBeInTheDocument();
  });

  it("after the last Mission it explains push, then offers to delete or keep the practice", async () => {
    const user = userEvent.setup();
    start(10, { status: "finished", explaining: true });
    renderPanel();
    expect(screen.getByText("What happened")).toBeInTheDocument();
    expect(screen.getByText("git push -u origin main")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Delete Practice Repository" }));
    expect(launch.endTutorial).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Keep It" }));
    expect(screen.queryByRole("complementary", { name: "Tutorial" })).toBeNull();
    expect(useTutorial.getState().practice).toEqual(PRACTICE);
  });

  it("Show me puts a ring around the Mission's target", async () => {
    const user = userEvent.setup();
    const target = document.createElement("button");
    target.setAttribute("data-tutorial-target", "toolbarBranch");
    document.body.append(target);
    useTabs.setState({ tabs: [PRACTICE_TAB], activeId: PRACTICE_TAB.id });
    current = facts({ head: { branch: "main", oid: A, parents: [], subject: "x" } });
    start(4);
    renderPanel();
    expect(screen.queryByTestId("spotlight-ring")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show Me" }));
    expect(screen.getByTestId("spotlight-ring")).toBeInTheDocument();
    target.remove();
  });
  it("Mission 1's Show Me rings the panel's own New Repository…, which starts in the practice folder", async () => {
    const user = userEvent.setup();
    start(0);
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Show Me" }));
    expect(screen.getByTestId("spotlight-ring")).toBeInTheDocument();
    const target = findTarget(MISSION_TARGETS.createRepository ?? "newRepository");
    expect(target).not.toBeNull();
    await user.click(target as HTMLElement);
    expect(useRepoDialogs.getState().current?.initialDir).toBe(PRACTICE.projectDir);
  });

  it("a repository opened elsewhere during Mission 1 points back to the panel's button", async () => {
    start(0);
    renderPanel();
    expect(screen.queryByText(/isn't the practice folder/)).toBeNull();
    act(() => {
      useTabs.getState().openTab(summaryFor("/work/elsewhere"));
    });
    expect(await screen.findByText(/isn't the practice folder/)).toBeInTheDocument();
  });

  it("labels the terminal block and keeps repeated lines", async () => {
    useTabs.setState({ tabs: [PRACTICE_TAB], activeId: PRACTICE_TAB.id });
    current = facts({ head: { branch: "feature", oid: A, parents: [], subject: "x" } });
    start(5, { explaining: true });
    renderPanel();
    const block = screen.getByRole("group", { name: "In a terminal" });
    expect(within(block).getByText("git add hello.txt")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Collapse Tutorial" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });
});
