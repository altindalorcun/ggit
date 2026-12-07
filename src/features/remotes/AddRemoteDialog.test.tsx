import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { toast, Toaster, TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import {
  checkUrl,
  getBranchDivergence,
  getRefs,
  planAddRemote,
  planRemoveRemote,
  runPlan,
} from "../../ipc/repo";
import { ActionDialogHost } from "../actions/ActionDialogHost";
import { useActionDialogs } from "../actions/dialogs";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { useSettings } from "../settings/store";
import { RefsSidebar } from "../sidebar/RefsSidebar";

vi.mock("../../ipc/repo", () => ({
  checkUrl: vi.fn(),
  findCommitRow: vi.fn(),
  getBranchDivergence: vi.fn(),
  getRefs: vi.fn(),
  planAddRemote: vi.fn(),
  planRemoveRemote: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);

function refs(): RefsSnapshot {
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    local: [{ name: "main", target: MAIN, upstream: null, isHead: true }],
    remotes: [{ remote: "origin", branches: [] }],
    tags: [],
    stashes: [],
    operation: "none",
    conflictedCount: 0,
  };
}

function renderSidebar() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <TooltipProvider>
        <RefsSidebar tab={TAB} />
        <ActionDialogHost />
        <GitActionHost />
        <Toaster dismissLabel="Dismiss" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("Remotes in the sidebar", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    act(() => toast.dismiss());
    useGitActionStore.setState({ pending: null, busy: false });
    useActionDialogs.setState({ current: null });
    useSettings.setState({ showCommandPreview: false });
    useTabs.setState({ tabs: [TAB], activeId: TAB.id });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getRefs).mockResolvedValue(refs());
    vi.mocked(getBranchDivergence).mockResolvedValue([]);
    vi.mocked(checkUrl).mockReset();
    vi.mocked(checkUrl).mockImplementation(async (url) =>
      url.startsWith("ext::")
        ? { ok: false, reason: "extTransport" }
        : { ok: url !== "", reason: url === "" ? "empty" : null },
    );
    vi.mocked(planAddRemote).mockReset();
    vi.mocked(planAddRemote).mockResolvedValue({ planId: "add", commands: [], risky: null });
    vi.mocked(planRemoveRemote).mockReset();
    vi.mocked(planRemoveRemote).mockResolvedValue({ planId: "rm", commands: [], risky: null });
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  it("lists a remote with no fetched branches, and removes it from its menu", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const remotes = await screen.findByRole("group", { name: /Remotes/ });
    expect(within(remotes).getByRole("button", { name: /^origin/ })).toBeInTheDocument();
    await user.click(within(remotes).getByRole("button", { name: "More actions for origin" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove Remote origin" }));
    await waitFor(() => expect(planRemoveRemote).toHaveBeenCalledWith("/r/a", "origin"));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "rm"));
  });

  it("adds a remote from the Remotes menu, checking the name and URL as you type", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const remotes = await screen.findByRole("group", { name: /Remotes/ });
    await user.click(within(remotes).getByRole("button", { name: "Remotes actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Add Remote…" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Remote" });
    const name = within(dialog).getByLabelText("Name");
    const url = within(dialog).getByLabelText("URL");
    const submit = within(dialog).getByRole("button", { name: "Add Remote" });
    expect(submit).toBeDisabled();

    await user.type(name, "origin");
    expect(
      await within(dialog).findByText("A remote named “origin” already exists."),
    ).toBeVisible();
    await user.clear(name);
    await user.type(name, "upstream");
    await user.type(url, "ext::sh -c evil");
    expect(
      await within(dialog).findByText(
        "This kind of URL can run commands, so ggit doesn't allow it.",
      ),
    ).toBeVisible();
    expect(submit).toBeDisabled();

    await user.clear(url);
    await user.type(url, "https://example.com/repo.git");
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() =>
      expect(planAddRemote).toHaveBeenCalledWith(
        "/r/a",
        "upstream",
        "https://example.com/repo.git",
      ),
    );
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "add"));
  });
  it("opens prefilled from the Tutorial, and the fields stay editable", async () => {
    const user = userEvent.setup();
    vi.mocked(getRefs).mockResolvedValue({ ...refs(), remotes: [] });
    renderSidebar();
    await screen.findByRole("group", { name: /Local/ });
    act(() =>
      useActionDialogs
        .getState()
        .open({ kind: "addRemote", initial: { name: "origin", url: "/p/remote.git" } }, TAB.id),
    );
    const dialog = await screen.findByRole("dialog", { name: "Add Remote" });
    const name = within(dialog).getByLabelText("Name");
    const url = within(dialog).getByLabelText("URL");
    expect(name).toHaveValue("origin");
    expect(url).toHaveValue("/p/remote.git");
    const submit = within(dialog).getByRole("button", { name: "Add Remote" });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.clear(name);
    await user.type(name, "backup");
    expect(name).toHaveValue("backup");
    await user.click(submit);
    await waitFor(() =>
      expect(planAddRemote).toHaveBeenCalledWith("/r/a", "backup", "/p/remote.git"),
    );
  });
});
