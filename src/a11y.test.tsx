import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterAll, beforeAll, beforeEach, describe, it, vi } from "vitest";
import { createQueryClient, queryClient } from "./app/queryClient";
import { tabIdFor, useTabs } from "./app/store/tabs";
import type { RepoTab } from "./app/store/tabs";
import { RiskyActionDialog, Toaster, TooltipProvider } from "./design/primitives";
import { ChangesPanel } from "./features/changes/ChangesPanel";
import { CommandLogPanel } from "./features/command-log/CommandLogPanel";
import { useCommandLog } from "./features/command-log/store";
import { GraphView } from "./features/graph/GraphView";
import { PaletteHost } from "./features/palette/CommandPalette";
import { usePalette } from "./features/palette/store";
import { useRecentRepos } from "./features/repo/recent";
import { SettingsDialog } from "./features/settings/SettingsDialog";
import { useSettings } from "./features/settings/store";
import { applyFacts, useTutorial } from "./features/tutorial/store";
import { TutorialPanel } from "./features/tutorial/TutorialPanel";
import { WelcomeScreen } from "./features/welcome/WelcomeScreen";
import { initI18n } from "./i18n";
import type { GraphPage } from "./ipc/bindings/GraphPage";
import type { GraphPageRow } from "./ipc/bindings/GraphPageRow";
import type { PracticeFacts } from "./ipc/bindings/PracticeFacts";
import type { RefsSnapshot } from "./ipc/bindings/RefsSnapshot";
import type { WorkingStatus } from "./ipc/bindings/WorkingStatus";
import { getGraphPage, getPracticeFacts, getRefs, getStatus } from "./ipc/repo";
import { summaryFor } from "./test/summary";
import { expectNoAxeViolations } from "./test/axe";

vi.mock("./design/platform", () => ({ isMac: () => true, isWindows: () => false }));
vi.mock("./ipc/repo", () => ({
  getStatus: vi.fn(),
  getRefs: vi.fn(),
  getGraphPage: vi.fn(),
  findCommitRow: vi.fn(),
  getPracticeFacts: vi.fn(),
  getMergetoolConfig: vi.fn(async () => null),
  getCommitDetail: vi.fn(),
  getOperationState: vi.fn(),
  getConflict: vi.fn(),
  planStage: vi.fn(),
  planUnstage: vi.fn(),
  planDiscard: vi.fn(),
  planCommit: vi.fn(),
  runPlan: vi.fn(),
  refreshRepository: vi.fn(),
  openRepository: vi.fn(),
  closeRepository: vi.fn(),
  pickDirectory: vi.fn(),
  openInEditor: vi.fn(),
  revealInFolder: vi.fn(),
}));
vi.mock("./ipc/commands", () => ({
  appInfo: vi.fn(async () => ({
    appVersion: "0.1.0",
    gitStatus: "ready",
    gitVersion: "2.47.0",
    platform: "macos",
  })),
  reprobeGit: vi.fn(),
  getIdentity: vi.fn(async () => ({ name: "Ada", email: "ada@example.com" })),
}));
vi.mock("./ipc/events", () => ({ onRepoChanged: vi.fn(async () => () => undefined) }));
vi.mock("./features/tutorial/launch", () => ({
  launchTutorial: vi.fn(async () => undefined),
  endTutorial: vi.fn(async () => undefined),
  restartTutorial: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTheme: vi.fn().mockResolvedValue(undefined) }),
}));

const TAB: RepoTab = { id: tabIdFor("/r/a"), repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);

const STATUS: WorkingStatus = {
  head: { kind: "branch", name: "main", target: MAIN },
  upstream: null,
  staged: [{ path: "docs/guide.md", oldPath: null, kind: "modified" }],
  unstaged: [
    { path: "src/app.ts", oldPath: null, kind: "modified" },
    { path: "src/gone.ts", oldPath: null, kind: "deleted" },
  ],
  untracked: [{ path: "src/notes.txt", oldPath: null, kind: "untracked" }],
  conflicted: [],
  needsIndexRefresh: false,
  isClean: false,
};

const REFS: RefsSnapshot = {
  head: { kind: "branch", name: "main", target: MAIN },
  local: [{ name: "main", target: MAIN, upstream: null, isHead: true }],
  remotes: [],
  tags: [],
  stashes: [],
  operation: "none",
  conflictedCount: 0,
};

function graphRow(index: number): GraphPageRow {
  return {
    index,
    commit: {
      id: `c${index}x`.padEnd(40, "0"),
      shortId: `c${index}`.padEnd(7, "0"),
      parents: [`c${index + 1}x`.padEnd(40, "0")],
      summary: `Commit ${index}`,
      authorName: "Ada Lovelace",
      authorEmail: "ada@example.com",
      authorTime: 1_700_000_000 - index * 60,
    },
    graph: { lane: 0, color: 0, edges: [{ fromLane: 0, toLane: 0, color: 0, kind: "pass" }] },
  };
}

const PRACTICE = {
  id: "11111111-1111-4111-8111-111111111111",
  projectDir: "/data/practice/x/project",
  remoteDir: "/data/practice/x/remote.git",
};
const PRACTICE_FACTS: PracticeFacts = {
  exists: true,
  isRepository: false,
  seedChanged: false,
  seedStaged: false,
  head: { branch: null, oid: null, parents: [], subject: null },
  branches: [],
  operation: "none",
  conflicted: [],
  featureVsBase: null,
  remoteConfigured: null,
  remoteBaseOid: null,
};

function withProviders(node: ReactNode, client = createQueryClient()) {
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider>{node}</TooltipProvider>
    </QueryClientProvider>
  );
}

const sizeDescriptors = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
};

describe("accessibility (axe)", () => {
  beforeAll(async () => {
    await initI18n("en-US");
    // jsdom has no layout: give every element a box so the virtualized graph renders rows.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 560,
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 900,
    });
  });

  afterAll(() => {
    for (const [key, descriptor] of Object.entries(sizeDescriptors)) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
    }
  });

  beforeEach(() => {
    localStorage.clear();
    queryClient.clear();
    applyFacts(undefined);
    useSettings.setState({ showCommandPreview: false });
    useTabs.setState({ tabs: [TAB], activeId: TAB.id, restoring: false, newTab: null });
    usePalette.setState({ step: null, target: null, trail: [], canGoBack: false });
    useCommandLog.setState({ entries: [], open: true, showAll: true });
    useTutorial.setState({ status: "notStarted", practice: null, mission: 0, explaining: false });
    vi.mocked(getStatus).mockResolvedValue(STATUS);
    vi.mocked(getRefs).mockResolvedValue(REFS);
    vi.mocked(getPracticeFacts).mockResolvedValue(PRACTICE_FACTS);
    vi.mocked(getGraphPage).mockImplementation(async (_id, start, count) => {
      const rows = Array.from({ length: Math.min(5, count) }, (_, i) => graphRow(start + i));
      const page: GraphPage = { total: 5, maxLanes: 1, rows, graphGeneration: 1 };
      return page;
    });
  });

  it("Welcome Screen with recent repositories", async () => {
    useRecentRepos.setState({
      items: [summaryFor("/r/alpha"), summaryFor("/r/beta")].map((s) => ({
        path: s.path,
        name: s.name,
        openedAt: 1,
      })),
    });
    const { container } = render(withProviders(<WelcomeScreen />));
    await screen.findByText("alpha");
    await expectNoAxeViolations(container);
  });

  it("Settings dialog", async () => {
    render(withProviders(<SettingsDialog open onClose={() => {}} />));
    await screen.findByRole("dialog", { name: "Settings" });
    await expectNoAxeViolations(document.body);
  });

  it("Command Palette, open", async () => {
    const user = userEvent.setup();
    render(withProviders(<PaletteHost />));
    await user.keyboard("{Meta>}k{/Meta}");
    await screen.findByRole("combobox");
    await expectNoAxeViolations(document.body);
  });

  it("Changes panel with staged and unstaged files", async () => {
    const { container } = render(
      withProviders(
        <>
          <ChangesPanel tab={TAB} />
          <Toaster dismissLabel="Dismiss" />
        </>,
      ),
    );
    await screen.findByRole("region", { name: /Unstaged/ });
    await expectNoAxeViolations(container);
  });

  it("Command Log panel with entries", async () => {
    useCommandLog.setState({
      showAll: true,
      entries: [
        {
          id: 1,
          cwd: "/r/a",
          args: ["status", "--porcelain"],
          startedAtMs: 0,
          durationMs: 12,
          exitCode: 0,
          stdout: "",
          stderr: "",
          repoId: null,
          stdoutTruncated: false,
          stderrTruncated: false,
        },
        {
          id: 2,
          cwd: "/r/a",
          args: ["push"],
          startedAtMs: 0,
          durationMs: 40,
          exitCode: 1,
          stdout: "",
          stderr: "rejected",
          repoId: null,
          stdoutTruncated: false,
          stderrTruncated: false,
        },
      ],
    });
    const { container } = render(withProviders(<CommandLogPanel />));
    await screen.findByText("git push");
    await expectNoAxeViolations(container);
  });

  it("RiskyActionDialog", async () => {
    render(
      <RiskyActionDialog
        open
        running={false}
        title="Force push to origin/main?"
        consequence="This overwrites 3 commits on the remote that are not in your branch."
        command="git push --force-with-lease origin main"
        confirmLabel="Force Push"
        cancelLabel="Cancel"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    await screen.findByRole("alertdialog");
    await expectNoAxeViolations(document.body);
  });

  it("Tutorial panel", async () => {
    useTutorial.setState({
      status: "active",
      practice: PRACTICE,
      mission: 0,
      explaining: false,
      context: {},
      collapsed: false,
      firstLaunchSeen: true,
    });
    const { container } = render(withProviders(<TutorialPanel />, queryClient));
    await screen.findByRole("complementary", { name: "Tutorial" });
    await act(async () => {});
    await expectNoAxeViolations(container);
  });

  it("Graph with a few rows", async () => {
    const { container } = render(withProviders(<GraphView tab={TAB} />));
    await screen.findByText("Commit 0");
    await waitFor(() => screen.getByText("Commit 4"));
    await expectNoAxeViolations(container);
  });
});
