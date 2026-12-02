import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { Dialog } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import { getRefs, getStatus, planCheckout, planMerge, planStashPop, runPlan } from "../../ipc/repo";
import { ActionDialogHost } from "../actions/ActionDialogHost";
import type { ActionDialogComponents } from "../actions/ActionDialogHost";
import { useActionDialogs } from "../actions/dialogs";
import { useGitActionStore } from "../actions/useGitAction";
import { useCommandLog } from "../command-log/store";
import { resetGitReadiness } from "../git/useGitReady";
import { useSettings } from "../settings/store";
import { PaletteHost } from "./CommandPalette";
import { usePalette } from "./store";

vi.mock("../../design/platform", () => ({ isMac: vi.fn(() => false) }));
vi.mock("../../ipc/repo", () => ({
  getRefs: vi.fn(),
  getStatus: vi.fn(),
  planCheckout: vi.fn(),
  planDeleteBranch: vi.fn(),
  planDeleteTag: vi.fn(),
  planMerge: vi.fn(),
  planMergeAbort: vi.fn(),
  planStashApply: vi.fn(),
  planStashPop: vi.fn(),
  planStashDrop: vi.fn(),
  refreshRepository: vi.fn(),
  runPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const TAB: RepoTab = { id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "a" };
const MAIN = "a".repeat(40);
const plan: OpPlanView = { planId: "p", commands: [], risky: null };

function refs(over: Partial<RefsSnapshot> = {}): RefsSnapshot {
  const branch = (name: string, target: string) => ({
    name,
    target,
    upstream: null,
    isHead: name === "main",
    ahead: null,
    behind: null,
  });
  return {
    head: { kind: "branch", name: "main", target: MAIN },
    local: [branch("main", MAIN), branch("feat", "b".repeat(40))],
    remotes: [
      {
        remote: "origin",
        branches: [{ name: "feat", fullName: "origin/feat", target: "c".repeat(40) }],
      },
    ],
    tags: [{ name: "v1.0", target: MAIN, annotated: false }],
    stashes: [{ index: 0, message: "On main: wip", target: "5".repeat(40) }],
    operation: "none",
    conflictedCount: 0,
    ...over,
  };
}

/** Stand-in dialogs: the palette only has to open the right one. */
const dialogs: ActionDialogComponents = {
  createBranch: ({ open, onClose }) => (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title="Create Branch">
      <input aria-label="Branch name" />
    </Dialog>
  ),
  stash: ({ open }) => (open ? <div role="dialog" data-state="open" aria-label="Stash" /> : null),
};

function renderPalette() {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <button type="button">Before</button>
      <input aria-label="Filter" />
      <PaletteHost />
      <ActionDialogHost components={dialogs} />
    </QueryClientProvider>,
  );
}

const combobox = () => screen.getByRole("combobox");
const options = () => within(screen.getByRole("listbox")).queryAllByRole("option");
const optionNames = () => options().map((o) => o.querySelector("[data-title]")?.textContent);
const active = () => {
  const id = combobox().getAttribute("aria-activedescendant");
  return id ? document.getElementById(id) : null;
};

/** Opens the palette with Ctrl+K once the active tab's refs (and git) are ready. */
async function openPalette(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("combobox");
  await waitFor(() =>
    expect(options().find((o) => o.textContent?.includes("Refresh"))).not.toHaveAttribute(
      "aria-disabled",
    ),
  );
}

describe("CommandPalette", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    usePalette.setState({ step: null, canGoBack: false });
    useTabs.setState({ tabs: [TAB], activeId: TAB.id, restoring: false });
    useActionDialogs.setState({ current: null });
    useGitActionStore.setState({ pending: null, busy: false });
    useCommandLog.setState({ entries: [], open: false });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(getRefs).mockReset();
    vi.mocked(getRefs).mockResolvedValue(refs());
    vi.mocked(getStatus).mockReset();
    vi.mocked(getStatus).mockReturnValue(new Promise(() => {}));
    for (const fn of [planCheckout, planMerge, planStashPop]) {
      vi.mocked(fn).mockReset();
      vi.mocked(fn).mockResolvedValue(plan);
    }
    vi.mocked(runPlan).mockReset();
    vi.mocked(runPlan).mockResolvedValue({ generation: 2 });
  });

  it("opens with Mod+K, closes with Esc, and gives focus back", async () => {
    const user = userEvent.setup();
    renderPalette();
    const before = screen.getByRole("button", { name: "Before" });
    await user.click(before);

    await openPalette(user);
    expect(screen.getByRole("dialog", { name: "Command Palette" })).toBeInTheDocument();
    expect(combobox()).toHaveFocus();
    expect(combobox()).toHaveAttribute("aria-expanded", "true");
    expect(combobox()).toHaveAttribute("aria-controls", screen.getByRole("listbox").id);
    // The palette does not list itself.
    expect(optionNames()).not.toContain("Command Palette");

    await user.keyboard("{Escape}");
    expect(usePalette.getState().step).toBeNull();
    expect(before).toHaveFocus();
    await waitFor(() => expect(screen.queryByRole("combobox")).not.toBeInTheDocument());
  });

  it("opens with Mod+K from inside a text field, and Mod+K again leaves it as it is", async () => {
    const user = userEvent.setup();
    renderPalette();
    await user.click(screen.getByRole("textbox", { name: "Filter" }));
    await openPalette(user);
    await user.click(combobox());
    await user.keyboard("check");
    await user.keyboard("{Enter}");
    expect(usePalette.getState().step).toBe("checkout");

    await user.keyboard("{Control>}k{/Control}");
    expect(usePalette.getState().step).toBe("checkout");
  });

  it("shows each row's title, command and shortcut, and filters as you type", async () => {
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);

    const stash = options().find((o) => o.textContent?.includes("Stash Changes…"));
    expect(stash).toHaveTextContent("git stash push");
    expect(stash?.querySelector("kbd")).toHaveTextContent("Ctrl+Shift+S");

    await user.keyboard("nb");
    expect(optionNames()[0]).toBe("New Branch…");
    expect(active()).toBe(options()[0]);

    await user.keyboard("{Backspace}{Backspace}zzzz");
    expect(options()).toHaveLength(0);
    expect(combobox()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("No matching actions")).toBeInTheDocument();
  });

  it("lists branches for Check Out Branch… and checks out the one picked", async () => {
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);

    await user.keyboard("check");
    expect(active()).toHaveTextContent("Check Out Branch…");
    await user.keyboard("{Enter}");

    expect(optionNames()).toEqual(["main", "feat", "origin/feat"]);
    expect(combobox()).toHaveValue("");
    const main = options()[0];
    expect(main).toHaveAttribute("aria-disabled", "true");
    expect(main).toHaveTextContent("main is already checked out.");
    // The first runnable branch is active.
    expect(active()).toBe(options()[1]);

    await user.keyboard("{ArrowDown}");
    expect(active()).toHaveTextContent("origin/feat");
    expect(active()).toHaveTextContent("git switch --track <remote>/<branch>");
    await user.keyboard("{ArrowUp}");
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(planCheckout).toHaveBeenCalledWith("/r/a", { kind: "local", name: "feat" }),
    );
    expect(usePalette.getState().step).toBeNull();
  });

  it("merges a branch picked by name into the current one", async () => {
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);
    await user.keyboard("merge");
    await user.keyboard("{Enter}");
    expect(usePalette.getState().step).toBe("merge");

    await user.keyboard("orfe");
    expect(optionNames()).toEqual(["origin/feat"]);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(planMerge).toHaveBeenCalledWith("/r/a", "refs/remotes/origin/feat"));
  });

  it("opens the new-branch dialog for the ref picked in Create Branch From…", async () => {
    const user = userEvent.setup();
    renderPalette();
    const before = screen.getByRole("button", { name: "Before" });
    await user.click(before);
    await openPalette(user);
    await user.keyboard("create branch from");
    await user.keyboard("{Enter}");

    expect(optionNames()).toEqual(["main", "feat", "origin/feat", "v1.0"]);
    await user.keyboard("v1");
    await user.keyboard("{Enter}");

    expect(useActionDialogs.getState().current?.dialog).toEqual({
      kind: "createBranch",
      from: { kind: "tag", name: "v1.0" },
    });
    expect(usePalette.getState().step).toBeNull();
    // The dialog takes focus; the palette's own focus return does not take it away.
    const name = await screen.findByRole("textbox", { name: "Branch name" });
    await waitFor(() => expect(name).toHaveFocus());
    expect(before).not.toHaveFocus();
  });

  it("goes back a step with Esc and with Backspace on an empty query", async () => {
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);
    await user.keyboard("check{Enter}");
    expect(usePalette.getState().step).toBe("checkout");

    await user.keyboard("{Escape}");
    expect(usePalette.getState().step).toBe("actions");
    expect(combobox()).toHaveValue("");
    expect(combobox()).toHaveFocus();

    await user.keyboard("check{Enter}fe");
    await user.keyboard("{Backspace}{Backspace}");
    expect(usePalette.getState().step).toBe("checkout");
    await user.keyboard("{Backspace}");
    expect(usePalette.getState().step).toBe("actions");
  });

  it("closes from a picker the toolbar opened directly", async () => {
    const user = userEvent.setup();
    renderPalette();
    act(() => usePalette.getState().show("merge"));
    await screen.findByRole("combobox");
    await waitFor(() => expect(optionNames()).toContain("feat"));
    await user.keyboard("{Escape}");
    expect(usePalette.getState().step).toBeNull();
  });

  it("lists a disabled Action with its reason, and Enter does nothing on it", async () => {
    vi.mocked(getRefs).mockResolvedValue(refs({ stashes: [] }));
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);

    await user.keyboard("pop stash");
    const pop = options()[0];
    expect(pop).toHaveTextContent("Pop Stash");
    expect(pop).toHaveAttribute("aria-disabled", "true");
    expect(pop).toHaveTextContent("There are no stashes.");
    expect(active()).toBe(pop);

    await user.keyboard("{Enter}");
    await user.click(pop);
    expect(planStashPop).not.toHaveBeenCalled();
    expect(usePalette.getState().step).toBe("actions");
  });

  it("runs an Action with the mouse", async () => {
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);
    const log = options().find((o) => o.textContent?.includes("Command Log"));
    if (!log) throw new Error("no Command Log row");
    await user.click(log);
    expect(useCommandLog.getState().open).toBe(true);
    expect(usePalette.getState().step).toBeNull();
  });

  it("escapes hidden characters in ref names", async () => {
    const name = "fe‮at";
    vi.mocked(getRefs).mockResolvedValue(
      refs({
        local: [
          { name: "main", target: MAIN, upstream: null, isHead: true, ahead: null, behind: null },
          { name, target: MAIN, upstream: null, isHead: false, ahead: null, behind: null },
        ],
      }),
    );
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);
    await user.keyboard("check{Enter}");
    expect(optionNames()).toContain("fe\\u202eat");
  });

  it("runs the shortcut table's Actions for the active tab", async () => {
    const user = userEvent.setup();
    renderPalette();
    // Opening the palette once waits until the tab's refs and git are ready.
    await openPalette(user);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("combobox")).not.toBeInTheDocument());

    await user.keyboard("{Control>}{Shift>}p{/Shift}{/Control}");
    await waitFor(() => expect(planStashPop).toHaveBeenCalledWith("/r/a", 0, "5".repeat(40)));

    await user.keyboard("{Control>}j{/Control}");
    expect(useCommandLog.getState().open).toBe(true);

    await user.keyboard("{Control>}{Shift>}n{/Shift}{/Control}");
    expect(useActionDialogs.getState().current?.dialog).toEqual({
      kind: "createBranch",
      from: { kind: "local", name: "main" },
    });

    // A dialog is open now: only Mod+K still works, and opens the palette over it.
    const name = await screen.findByRole("textbox", { name: "Branch name" });
    await waitFor(() => expect(name).toHaveFocus());
    await user.keyboard("{Control>}j{/Control}");
    expect(useCommandLog.getState().open).toBe(true);
    await user.keyboard("{Control>}k{/Control}");
    expect(usePalette.getState().step).toBe("actions");
    await waitFor(() => expect(combobox()).toHaveFocus());
    // Esc closes the palette only, and focus goes back into the dialog.
    await user.keyboard("{Escape}");
    expect(usePalette.getState().step).toBeNull();
    expect(useActionDialogs.getState().current).not.toBeNull();
    expect(name).toHaveFocus();
  });

  it("offers only app Actions with no repository open", async () => {
    useTabs.setState({ tabs: [], activeId: null, restoring: false });
    const user = userEvent.setup();
    renderPalette();
    await user.keyboard("{Control>}k{/Control}");
    await screen.findByRole("combobox");
    expect(optionNames()).toEqual(["Show or Hide Command Log"]);
    await user.keyboard("{Enter}");
    expect(useCommandLog.getState().open).toBe(true);
  });
});
