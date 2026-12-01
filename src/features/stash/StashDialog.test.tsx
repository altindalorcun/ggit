import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import { getRefs, planStashPush, runPlan } from "../../ipc/repo";
import { ActionDialogHost } from "../actions/ActionDialogHost";
import { useActionDialogs } from "../actions/dialogs";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { useSettings } from "../settings/store";

vi.mock("../../ipc/repo", () => ({
  getRefs: vi.fn(),
  planStashPush: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);

const REFS: RefsSnapshot = {
  head: { kind: "branch", name: "main", target: MAIN },
  local: [{ name: "main", target: MAIN, upstream: null, isHead: true, ahead: null, behind: null }],
  remotes: [],
  tags: [],
  stashes: [],
  operation: "none",
  conflictedCount: 0,
};

const plan: OpPlanView = { planId: "p", commands: [], risky: null };

function show() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ActionDialogHost />
    </QueryClientProvider>,
  );
  act(() => useActionDialogs.getState().open({ kind: "stash" }, TAB.id));
  return screen.getByRole("dialog");
}

describe("StashDialog", () => {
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
    vi.mocked(planStashPush).mockReset();
    vi.mocked(planStashPush).mockResolvedValue(plan);
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  it("stashes with the message and untracked files on Enter, then closes", async () => {
    const user = userEvent.setup();
    const dialog = show();
    expect(dialog).toHaveAccessibleName("Stash Changes");
    const message = screen.getByRole("textbox", { name: "Message (optional)" });
    expect(message).toHaveFocus();
    await waitFor(() => expect(message).toHaveAttribute("placeholder", "WIP on main"));
    expect(screen.getByRole("checkbox", { name: "Include untracked files" })).toBeChecked();
    await waitFor(() => expect(screen.getByRole("button", { name: "Stash" })).toBeEnabled());

    await user.type(message, "msg{Enter}");
    await waitFor(() => expect(planStashPush).toHaveBeenCalledWith("/r/a", "msg", true));
    await waitFor(() => expect(runPlan).toHaveBeenCalledWith("/r/a", "p"));
    expect(useActionDialogs.getState().current).toBeNull();
  });

  it("sends no message when the field is blank, and leaves untracked files when unchecked", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("checkbox", { name: "Include untracked files" }));
    await user.type(screen.getByRole("textbox", { name: "Message (optional)" }), "   ");
    const stash = screen.getByRole("button", { name: "Stash" });
    await waitFor(() => expect(stash).toBeEnabled());
    await user.click(stash);
    await waitFor(() => expect(planStashPush).toHaveBeenCalledWith("/r/a", null, false));
  });

  it("uses git's own default message for a detached HEAD as the placeholder", async () => {
    vi.mocked(getRefs).mockResolvedValue({
      ...REFS,
      head: { kind: "detached", target: "c0ffee1".padEnd(40, "0") },
    });
    show();
    const message = screen.getByRole("textbox", { name: "Message (optional)" });
    await waitFor(() => expect(message).toHaveAttribute("placeholder", "WIP on (no branch)"));
  });
});
