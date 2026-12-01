import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { RepoTab } from "../../app/store/tabs";
import { toast } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { CommitDetail } from "../../ipc/bindings/CommitDetail";
import { getCommitDetail } from "../../ipc/repo";
import { formatAbsoluteDate } from "../graph/formatDate";
import { useSelection } from "../graph/selection";
import { CommitDetailPanel } from "./CommitDetailPanel";
import { useDiffView } from "./diffStore";

vi.mock("../../ipc/repo", () => ({ getCommitDetail: vi.fn(), getRefs: vi.fn() }));
vi.mock("../../design/primitives", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../design/primitives")>();
  return { ...actual, toast: vi.fn() };
});

const ID = "3f2a9c1e5b7d4a6f8e0c2b4d6f8a0c2e4b6d8f0a";
const PARENT_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const PARENT_B = "b1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const DETAIL: CommitDetail = {
  id: ID,
  parents: [PARENT_A, PARENT_B],
  message: "Add the refs sidebar\n\nSections collapse and remember it.\nThe filter is per tab.\n",
  authorName: "Ada Lovelace",
  authorEmail: "ada@example.com",
  authorTime: 1_700_000_000,
  committerName: "Ada Lovelace",
  committerEmail: "ada@example.com",
  committerTime: 1_700_000_000,
  files: [
    {
      path: "src/features/sidebar/RefsSidebar.tsx",
      oldPath: null,
      status: "added",
      additions: 120,
      deletions: 0,
      binary: false,
      tooLarge: false,
    },
    {
      path: "src/app/AppShell.tsx",
      oldPath: null,
      status: "modified",
      additions: 12,
      deletions: 3,
      binary: false,
      tooLarge: false,
    },
    {
      path: "assets/logo.png",
      oldPath: null,
      status: "modified",
      additions: 0,
      deletions: 0,
      binary: true,
      tooLarge: false,
    },
    {
      path: "data/huge.json",
      oldPath: null,
      status: "added",
      additions: 0,
      deletions: 0,
      binary: false,
      tooLarge: true,
    },
    {
      path: "docs/new-name.md",
      oldPath: "docs/old-name.md",
      status: "renamed",
      additions: 1,
      deletions: 1,
      binary: false,
      tooLarge: false,
    },
  ],
};

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };

function renderPanel(tab: RepoTab = TAB) {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <CommitDetailPanel tab={tab} />
    </QueryClientProvider>,
  );
}

function selectCommit(id: string | null) {
  act(() => useSelection.getState().select(TAB.id, id));
}

const fileRow = (path: RegExp) => screen.getByRole("button", { name: path });

describe("CommitDetailPanel", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    useSelection.setState({ selectedByTab: {} });
    useDiffView.setState({ open: null });
    vi.mocked(getCommitDetail).mockReset();
    vi.mocked(getCommitDetail).mockResolvedValue(DETAIL);
    vi.mocked(toast).mockReset();
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("asks for a selection when no commit is selected", () => {
    renderPanel();
    expect(screen.getByText("No commit selected")).toBeInTheDocument();
    expect(getCommitDetail).not.toHaveBeenCalled();
  });

  it("shows skeletons while the commit loads", () => {
    vi.mocked(getCommitDetail).mockReturnValue(new Promise(() => {}));
    selectCommit(ID);
    renderPanel();
    expect(screen.getByRole("status")).toHaveTextContent("Loading commit");
  });

  it("renders summary, body, author, date, SHA and parents", async () => {
    selectCommit(ID);
    renderPanel();
    expect(await screen.findByRole("heading", { name: "Add the refs sidebar" })).toBeVisible();
    expect(getCommitDetail).toHaveBeenCalledWith("/r/a", ID);
    expect(
      screen.getByText(/Sections collapse and remember it\.\s+The filter is per tab\./),
    ).toBeVisible();
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    expect(screen.getByText("AL")).toBeInTheDocument();
    expect(screen.getByText(formatAbsoluteDate(1_700_000_000, "en"))).toBeInTheDocument();
    expect(screen.getByText(ID)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Select parent a1b2c3d" })).toHaveTextContent(
      "a1b2c3d",
    );
    expect(screen.getByRole("button", { name: "Select parent b1b2c3d" })).toBeInTheDocument();
  });

  it("renders the body exactly as committed, line for line", async () => {
    const body = [
      "Closes: #12",
      "Refs #13",
      "",
      "```ts",
      "const a = 1;",
      "  const b = 2;",
      "```",
      "> quoted line",
      "# Heading",
      "- item one",
      "  continued",
    ].join("\n");
    vi.mocked(getCommitDetail).mockResolvedValue({ ...DETAIL, message: `Title\n\n${body}\n` });
    selectCommit(ID);
    renderPanel();
    await screen.findByRole("heading", { name: "Title" });
    const paragraph = screen.getByText((_, el) => el?.tagName === "P" && el.textContent === body);
    expect(paragraph).toBeInTheDocument();
  });

  it("detail panel renders files with counts for mocked detail", async () => {
    selectCommit(ID);
    renderPanel();
    const list = await screen.findByRole("list", { name: /5 changed files/ });
    expect(within(list).getAllByRole("listitem")).toHaveLength(5);

    const added = fileRow(/RefsSidebar\.tsx/);
    expect(added).toHaveTextContent("+120");
    expect(added).toHaveTextContent("−0");
    expect(within(added).getByLabelText("Added")).toBeInTheDocument();

    const modified = fileRow(/AppShell\.tsx/);
    expect(modified).toHaveTextContent("+12");
    expect(modified).toHaveTextContent("−3");
    expect(within(modified).getByLabelText("Modified")).toBeInTheDocument();

    const binary = fileRow(/logo\.png/);
    expect(binary).toHaveTextContent("binary");
    expect(binary).not.toHaveTextContent("+0");

    const huge = fileRow(/huge\.json/);
    expect(huge).toHaveTextContent("too large");
    expect(huge).not.toHaveTextContent("+0");

    const renamed = fileRow(/new-name\.md/);
    expect(renamed).toHaveTextContent("old-name.md");
    expect(within(renamed).getByLabelText("Renamed")).toBeInTheDocument();

    expect(screen.getByText("+133")).toBeInTheDocument();
    expect(screen.getByText("−4")).toBeInTheDocument();
  });

  it("selects a parent when its short SHA is clicked", async () => {
    const user = userEvent.setup();
    selectCommit(ID);
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Select parent b1b2c3d" }));
    expect(useSelection.getState().selectedByTab[TAB.id]).toBe(PARENT_B);
  });

  it("copies the SHA and confirms with a toast", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    selectCommit(ID);
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Copy SHA" }));
    expect(writeText).toHaveBeenCalledWith(ID);
    expect(toast).toHaveBeenCalledWith("Copied", { kind: "success" });
  });

  it("reports an unavailable clipboard with an error toast", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
    });
    selectCommit(ID);
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Copy SHA" }));
    expect(toast).toHaveBeenCalledWith("Couldn't copy to the clipboard", { kind: "error" });
  });

  it("shows load errors inline with a retry", async () => {
    const user = userEvent.setup();
    vi.mocked(getCommitDetail).mockRejectedValueOnce({
      kind: "git",
      message: "no such commit",
    });
    selectCommit(ID);
    renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't load the commit: no such commit",
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Add the refs sidebar" })).toBeVisible();
    expect(getCommitDetail).toHaveBeenCalledTimes(2);
  });

  it("opens a file's diff and marks its row", async () => {
    const user = userEvent.setup();
    selectCommit(ID);
    renderPanel();
    await user.click(await screen.findByRole("button", { name: /AppShell\.tsx/ }));
    expect(useDiffView.getState().open).toEqual({
      tabId: TAB.id,
      commitId: ID,
      path: "src/app/AppShell.tsx",
    });
    expect(fileRow(/AppShell\.tsx/)).toHaveAttribute("aria-current", "true");
  });

  it("fetches only the last of five rapid selections", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPanel();
      const ids = ["c1", "c2", "c3", "c4", "c5"].map((c) => c.padEnd(40, "0"));
      for (const id of ids) {
        selectCommit(id);
        act(() => vi.advanceTimersByTime(30));
      }
      act(() => vi.advanceTimersByTime(150));
      await waitFor(() => expect(getCommitDetail).toHaveBeenCalledTimes(1));
      expect(getCommitDetail).toHaveBeenCalledWith("/r/a", ids[4]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a cached commit at once, without waiting for the debounce", async () => {
    selectCommit(ID);
    renderPanel();
    await screen.findByRole("heading", { name: "Add the refs sidebar" });
    selectCommit(PARENT_A);
    selectCommit(ID);
    expect(screen.getByRole("heading", { name: "Add the refs sidebar" })).toBeVisible();
    expect(getCommitDetail).toHaveBeenCalledTimes(1);
  });
});
