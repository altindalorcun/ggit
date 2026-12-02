import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefNameCheck } from "../../ipc/bindings/RefNameCheck";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import {
  checkRefName,
  getCommitDetail,
  getRefs,
  planCreateBranch,
  planCreateTag,
  planRenameBranch,
  runPlan,
} from "../../ipc/repo";
import { ActionDialogHost } from "../actions/ActionDialogHost";
import { useActionDialogs } from "../actions/dialogs";
import { GitActionHost } from "../actions/GitActionHost";
import type { ActionDialog } from "../actions/dialogs";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { useSettings } from "../settings/store";

vi.mock("../../ipc/repo", () => ({
  checkRefName: vi.fn(),
  getCommitDetail: vi.fn(),
  getRefs: vi.fn(),
  planCreateBranch: vi.fn(),
  planCreateTag: vi.fn(),
  planRenameBranch: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);
const COMMIT = "c0ffee1".padEnd(40, "0");

const REFS: RefsSnapshot = {
  head: { kind: "branch", name: "main", target: MAIN },
  local: [{ name: "main", target: MAIN, upstream: null, isHead: true }],
  remotes: [],
  tags: [],
  stashes: [],
  operation: "none",
  conflictedCount: 0,
};

const plan: OpPlanView = { planId: "p", commands: [], risky: null };

/** `check_ref_name`'s answers for the names the tests type. */
function answer(name: string): RefNameCheck {
  if (name === "") return { ok: false, reason: "empty", exists: false, clash: null };
  if (name.includes(".."))
    return { ok: false, reason: "invalidSequence", exists: false, clash: null };
  if (name === "main" || name === "v1")
    return { ok: true, reason: null, exists: true, clash: null };
  if (name.startsWith("main/"))
    return { ok: true, reason: "pathClash", exists: true, clash: "main" };
  return { ok: true, reason: null, exists: false, clash: null };
}

function show(dialog: ActionDialog) {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ActionDialogHost />
    </QueryClientProvider>,
  );
  act(() => useActionDialogs.getState().open(dialog, TAB.id));
  return screen.getByRole("dialog");
}

describe("branch and tag dialogs", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    useTabs.setState({ tabs: [TAB], activeId: TAB.id });
    useActionDialogs.setState({ current: null });
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue(REFS);
    vi.mocked(checkRefName).mockReset();
    vi.mocked(checkRefName).mockImplementation(async (_id, _kind, name) => answer(name));
    vi.mocked(getCommitDetail).mockReset();
    vi.mocked(getCommitDetail).mockResolvedValue({
      id: COMMIT,
      parents: [],
      message: "Fix the parser\n\nLonger body.",
      authorName: "Ada",
      authorEmail: "ada@example.com",
      authorTime: 0,
      committerName: "Ada",
      committerEmail: "ada@example.com",
      committerTime: 0,
      files: [],
    });
    for (const fn of [planCreateBranch, planCreateTag, planRenameBranch]) {
      vi.mocked(fn).mockReset();
      vi.mocked(fn).mockResolvedValue(plan);
    }
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  describe("create branch", () => {
    it("shows why an invalid name is refused and keeps Create disabled", async () => {
      const user = userEvent.setup();
      show({ kind: "createBranch", from: { kind: "local", name: "main" } });
      const field = screen.getByRole("textbox", { name: "Branch name" });
      const create = screen.getByRole("button", { name: "Create Branch" });
      // Nothing typed yet: no error, nothing to create.
      expect(field).not.toHaveAttribute("aria-invalid");
      expect(create).toBeDisabled();

      await user.type(field, "a..b");
      const reason = await screen.findByText(/sequence Git doesn't allow/);
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field.getAttribute("aria-describedby") ?? "").toContain(reason.id);
      expect(create).toBeDisabled();
      await user.keyboard("{Enter}");
      expect(planCreateBranch).not.toHaveBeenCalled();
    });

    it("says an existing name already exists", async () => {
      const user = userEvent.setup();
      show({ kind: "createBranch", from: { kind: "local", name: "main" } });
      await user.type(screen.getByRole("textbox", { name: "Branch name" }), "main");
      expect(await screen.findByText("A branch named “main” already exists.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Create Branch" })).toBeDisabled();
    });

    it("says a name that would be a folder of an existing one can't be used", async () => {
      const user = userEvent.setup();
      show({ kind: "createBranch", from: { kind: "local", name: "main" } });
      await user.type(screen.getByRole("textbox", { name: "Branch name" }), "main/x");
      expect(
        await screen.findByText(
          "“main” already exists, so “main/x” can't be used: one name can't be a folder of another.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Create Branch" })).toBeDisabled();
    });

    it("creates and checks out a valid name from the start point on Enter", async () => {
      const user = userEvent.setup();
      show({ kind: "createBranch", from: { kind: "local", name: "main" } });
      expect(screen.getByRole("dialog")).toHaveTextContent("Start point");
      expect(screen.getByRole("dialog")).toHaveTextContent("main");
      expect(screen.getByRole("checkbox", { name: "Check out after creating" })).toBeChecked();

      await user.type(screen.getByRole("textbox", { name: "Branch name" }), "feature/login");
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Create Branch" })).toBeEnabled(),
      );
      await user.keyboard("{Enter}");

      await waitFor(() =>
        expect(planCreateBranch).toHaveBeenCalledWith(
          "/r/a",
          "feature/login",
          "refs/heads/main",
          true,
        ),
      );
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "p"));
      expect(useActionDialogs.getState().current).toBeNull();
    });

    it("gives focus back to what started it after create → Command Preview → Run", async () => {
      useSettings.setState({ showCommandPreview: true });
      const user = userEvent.setup();
      render(
        <QueryClientProvider client={createQueryClient()}>
          <main>
            <button type="button">New branch</button>
          </main>
          <ActionDialogHost />
          <GitActionHost />
        </QueryClientProvider>,
      );
      const origin = screen.getByRole("button", { name: "New branch" });
      await user.click(origin);
      act(() =>
        useActionDialogs
          .getState()
          .open({ kind: "createBranch", from: { kind: "local", name: "main" } }, TAB.id),
      );
      const field = await screen.findByRole("textbox", { name: "Branch name" });
      await waitFor(() => expect(field).toHaveFocus());
      await user.type(field, "feature/x");
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Create Branch" })).toBeEnabled(),
      );
      await user.keyboard("{Enter}");

      const run = await screen.findByRole("button", { name: "Run" });
      await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
      await user.click(run);
      await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "p"));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(origin).toHaveFocus();
    });

    it("validates only the latest name: a stale answer never wins", async () => {
      const user = userEvent.setup();
      const pending = new Map<string, (check: RefNameCheck) => void>();
      vi.mocked(checkRefName).mockImplementation(
        (_id, _kind, name) => new Promise((resolve) => pending.set(name, resolve)),
      );
      show({ kind: "createBranch", from: { kind: "local", name: "main" } });
      const field = screen.getByRole("textbox", { name: "Branch name" });

      await user.type(field, "a..");
      await waitFor(() => expect(pending.has("a..")).toBe(true));
      await user.type(field, "b");
      await waitFor(() => expect(pending.has("a..b")).toBe(true));
      // Typed in one burst: debounced, never checked letter by letter.
      expect(pending.has("a.")).toBe(false);

      act(() => pending.get("a..b")?.({ ok: true, reason: null, exists: false, clash: null }));
      act(() =>
        pending.get("a..")?.({ ok: false, reason: "invalidSequence", exists: false, clash: null }),
      );
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Create Branch" })).toBeEnabled(),
      );
      expect(field).not.toHaveAttribute("aria-invalid");
    });

    it("creates without checking out when the box is cleared, from a commit", async () => {
      const user = userEvent.setup();
      show({ kind: "createBranch", from: { kind: "commit", id: COMMIT } });
      expect(await screen.findByText("Fix the parser")).toBeInTheDocument();
      expect(screen.getByRole("dialog")).toHaveTextContent("c0ffee1");

      await user.click(screen.getByRole("checkbox", { name: "Check out after creating" }));
      await user.type(screen.getByRole("textbox", { name: "Branch name" }), "hotfix");
      const create = screen.getByRole("button", { name: "Create Branch" });
      await waitFor(() => expect(create).toBeEnabled());
      await user.click(create);
      await waitFor(() =>
        expect(planCreateBranch).toHaveBeenCalledWith("/r/a", "hotfix", COMMIT, false),
      );
    });
  });

  describe("rename branch", () => {
    it("prefills the old name and renames to the new one", async () => {
      const user = userEvent.setup();
      show({ kind: "renameBranch", name: "feat" });
      const field = screen.getByRole("textbox", { name: "New name" });
      expect(field).toHaveValue("feat");
      // Unchanged: nothing to rename, and no error.
      expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
      expect(field).not.toHaveAttribute("aria-invalid");

      await user.clear(field);
      await user.type(field, "feature");
      await waitFor(() => expect(screen.getByRole("button", { name: "Rename" })).toBeEnabled());
      await user.keyboard("{Enter}");
      await waitFor(() => expect(planRenameBranch).toHaveBeenCalledWith("/r/a", "feat", "feature"));
    });
  });

  describe("create tag", () => {
    it("says a message makes the tag annotated", async () => {
      const user = userEvent.setup();
      show({ kind: "createTag", target: { kind: "commit", id: COMMIT } });
      expect(screen.getByText(/lightweight tag/)).toBeInTheDocument();

      const message = screen.getByRole("textbox", { name: /Message/ });
      await user.type(message, "Release 1");
      expect(screen.getByText(/annotated tag/)).toBeInTheDocument();
      expect(screen.queryByText(/lightweight tag/)).not.toBeInTheDocument();

      await user.clear(message);
      expect(screen.getByText(/lightweight tag/)).toBeInTheDocument();
    });

    it("creates an annotated tag with the message, a lightweight one without", async () => {
      const user = userEvent.setup();
      show({ kind: "createTag", target: { kind: "local", name: "main" } });
      await user.type(screen.getByRole("textbox", { name: "Tag name" }), "v2");
      await user.type(screen.getByRole("textbox", { name: /Message/ }), "Second release");
      const create = screen.getByRole("button", { name: "Create Tag" });
      await waitFor(() => expect(create).toBeEnabled());
      await user.click(create);
      await waitFor(() =>
        expect(planCreateTag).toHaveBeenCalledWith(
          "/r/a",
          "v2",
          "refs/heads/main",
          "Second release",
        ),
      );
    });

    it("refuses an existing tag name", async () => {
      const user = userEvent.setup();
      show({ kind: "createTag", target: { kind: "commit", id: COMMIT } });
      await user.type(screen.getByRole("textbox", { name: "Tag name" }), "v1");
      expect(await screen.findByText("A tag named “v1” already exists.")).toBeInTheDocument();
      expect(checkRefName).toHaveBeenLastCalledWith("/r/a", "tag", "v1");
    });
  });
});
