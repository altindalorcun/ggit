import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { Dialog, Toaster } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { appInfo } from "../../ipc/commands";
import {
  getRefs,
  getStatus,
  planCheckout,
  planDeleteBranch,
  planMerge,
  planStashDrop,
  planStashPop,
  pickDirectory,
  runPlan,
} from "../../ipc/repo";
import { ActionDialogHost } from "../actions/ActionDialogHost";
import type { ActionDialogComponents } from "../actions/ActionDialogHost";
import { useActionDialogs } from "../actions/dialogs";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { useCommandLog } from "../command-log/store";
import { resetGitReadiness } from "../git/useGitReady";
import { useSettings } from "../settings/store";
import { useSettingsDialog } from "../settings/useSettingsDialog";
import { useRepoDialogs } from "../welcome/repoDialogs";
import { PaletteHost } from "./CommandPalette";
import { usePalette } from "./store";

vi.mock("../../design/platform", () => ({ isMac: vi.fn(() => false), isWindows: () => false }));
vi.mock("../../ipc/repo", () => ({
  openRepository: vi.fn(),
  pickDirectory: vi.fn(),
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

function renderPalette(client = createQueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <button type="button">Before</button>
      <input aria-label="Filter" />
      <PaletteHost />
      <ActionDialogHost components={dialogs} />
      <GitActionHost />
      <Toaster dismissLabel="Dismiss" />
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
    useRepoDialogs.setState({ current: null });
    resetGitReadiness();
    usePalette.setState({ step: null, target: null, trail: [], canGoBack: false });
    useTabs.setState({ tabs: [TAB], activeId: TAB.id, restoring: false, newTab: null });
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
    for (const fn of [planCheckout, planMerge, planStashPop, planStashDrop, planDeleteBranch]) {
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
    expect(active()).toHaveTextContent("git switch -c <branch> --track <remote>/<branch>");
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
    // Closing the dialog gives focus back to where it was before the palette opened.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(before).toHaveFocus());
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

  it("going back a step highlights the row the user had there, by key", async () => {
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);
    const activeTitle = () => active()?.querySelector("[data-title]")?.textContent;
    // Move down to Branch… (not the first runnable row) and open it.
    while (activeTitle() !== "Branch…") await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter}");
    expect(usePalette.getState().step).toBe("branch");
    await user.keyboard("{ArrowDown}");
    const branch = activeTitle();
    expect(branch).not.toBe(optionNames()[0]);
    await user.keyboard("{Enter}");
    expect(usePalette.getState().step).toBe("target");

    await user.keyboard("{Escape}");
    expect(usePalette.getState().step).toBe("branch");
    expect(activeTitle()).toBe(branch);
    await user.keyboard("{Backspace}");
    expect(usePalette.getState().step).toBe("actions");
    expect(activeTitle()).toBe("Branch…");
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
          { name: "main", target: MAIN, upstream: null, isHead: true },
          { name, target: MAIN, upstream: null, isHead: false },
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

    // A dialog is open now: no shortcut works, not even Mod+K (the palette never opens
    // over a dialog).
    const name = await screen.findByRole("textbox", { name: "Branch name" });
    await waitFor(() => expect(name).toHaveFocus());
    await user.keyboard("{Control>}j{/Control}");
    expect(useCommandLog.getState().open).toBe(true);
    await user.keyboard("{Control>}k{/Control}");
    expect(usePalette.getState().step).toBeNull();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(name).toHaveFocus();
  });

  it("says why a shortcut's Action can't run, in a toast", async () => {
    vi.mocked(getRefs).mockResolvedValue(refs({ stashes: [] }));
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("combobox")).not.toBeInTheDocument());

    await user.keyboard("{Control>}{Shift>}p{/Shift}{/Control}");
    expect(await screen.findByText("There are no stashes.")).toBeInTheDocument();
    expect(planStashPop).not.toHaveBeenCalled();
  });

  it("never runs a neighbour when the highlighted ref disappears", async () => {
    const client = createQueryClient();
    const user = userEvent.setup();
    renderPalette(client);
    await openPalette(user);
    await user.keyboard("check{Enter}");
    await user.keyboard("{ArrowDown}");
    expect(active()).toHaveTextContent("origin/feat");

    // origin/feat is pruned (a fetch elsewhere) while it is highlighted.
    vi.mocked(getRefs).mockResolvedValue(refs({ remotes: [] }));
    await act(() => client.invalidateQueries({ queryKey: ["refs"] }));
    await waitFor(() => expect(optionNames()).toEqual(["main", "feat"]));

    expect(screen.getByText("origin/feat no longer exists.")).toBeInTheDocument();
    expect(active()).toHaveTextContent("feat");
    await user.keyboard("{Enter}");
    expect(planCheckout).not.toHaveBeenCalled();
    expect(usePalette.getState().step).toBe("checkout");

    // Moving on clears the notice; Enter runs what is highlighted then.
    await user.keyboard("{ArrowDown}");
    expect(screen.queryByText("origin/feat no longer exists.")).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(planCheckout).toHaveBeenCalledWith("/r/a", { kind: "local", name: "feat" }),
    );
  });

  it("shows a refs read error with Try again, not Loading forever", async () => {
    vi.mocked(getRefs).mockRejectedValue({ kind: "io", message: "disk on fire" });
    const user = userEvent.setup();
    renderPalette();
    act(() => usePalette.getState().show("checkout"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load branches.");
    expect(screen.queryByText("Loading branches…")).not.toBeInTheDocument();

    vi.mocked(getRefs).mockResolvedValue(refs());
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(optionNames()).toEqual(["main", "feat", "origin/feat"]));
  });

  it("says so when a repository has no branches yet", async () => {
    vi.mocked(getRefs).mockResolvedValue(
      refs({ head: { kind: "unborn", name: "main" }, local: [], remotes: [], tags: [] }),
    );
    const user = userEvent.setup();
    renderPalette();
    act(() => usePalette.getState().show("checkout"));
    expect(await screen.findByText("There are no branches yet.")).toBeInTheDocument();
    expect(options()).toHaveLength(0);
    await user.keyboard("{Escape}");
    expect(usePalette.getState().step).toBeNull();
  });

  it("checks out a remote branch in a repository with only remote branches", async () => {
    vi.mocked(getRefs).mockResolvedValue(
      refs({ head: { kind: "unborn", name: "main" }, local: [], tags: [] }),
    );
    const user = userEvent.setup();
    renderPalette();
    act(() => usePalette.getState().show("checkout"));
    await waitFor(() => expect(optionNames()).toEqual(["origin/feat"]));
    await waitFor(() => expect(options()[0]).not.toHaveAttribute("aria-disabled"));
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(planCheckout).toHaveBeenCalledWith("/r/a", {
        kind: "remote",
        fullName: "origin/feat",
      }),
    );
  });

  describe("Branch…, Tag… and Stash…", () => {
    /** Picks the generic step `title`, then the ref matching `query`. */
    async function pickRef(user: ReturnType<typeof userEvent.setup>, title: string, query: string) {
      await openPalette(user);
      const row = options().find((o) => o.querySelector("[data-title]")?.textContent === title);
      if (!row) throw new Error(`no ${title} row`);
      await user.click(row);
      await user.keyboard(query);
      await user.keyboard("{Enter}");
    }

    it("lists a branch's Actions, and Delete asks first in the Risky dialog", async () => {
      vi.mocked(planDeleteBranch).mockResolvedValue({
        planId: "del",
        commands: [{ args: ["branch", "-D", "feat"], stdinPreview: null }],
        risky: { kind: "deleteBranch", name: "feat", uniqueCommits: 2 },
      });
      const user = userEvent.setup();
      renderPalette();
      await openPalette(user);
      const branch = options().find(
        (o) => o.querySelector("[data-title]")?.textContent === "Branch…",
      );
      await user.click(branch as HTMLElement);
      expect(optionNames()).toEqual(["main", "feat", "origin/feat"]);
      await user.keyboard("feat{Enter}");

      expect(usePalette.getState().step).toBe("target");
      expect(screen.getByText("feat", { selector: "span" })).toBeInTheDocument();
      expect(optionNames()).toEqual([
        "Check Out feat",
        "Merge feat into main",
        "Create Branch Here…",
        "Create Tag Here…",
        "Rename feat…",
        "Delete feat…",
      ]);
      const del = options()[5];
      expect(del).toHaveTextContent("git branch -D <branch>");
      await user.keyboard("delete{Enter}");

      await waitFor(() => expect(planDeleteBranch).toHaveBeenCalledWith("/r/a", "feat"));
      expect(usePalette.getState().step).toBeNull();
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent(
        "2 commits on feat are not on any other branch and will be lost.",
      );
      expect(runPlan).not.toHaveBeenCalled();
    });

    it("drops the stash picked, by its own index and id", async () => {
      const second = "6".repeat(40);
      vi.mocked(getRefs).mockResolvedValue(
        refs({
          stashes: [
            { index: 0, message: "On main: wip", target: "5".repeat(40) },
            { index: 1, message: "On main: spike", target: second },
          ],
        }),
      );
      const user = userEvent.setup();
      renderPalette();
      await openPalette(user);
      await user.click(
        options().find(
          (o) => o.querySelector("[data-title]")?.textContent === "Stash…",
        ) as HTMLElement,
      );
      expect(optionNames()).toEqual(["stash@{0}: On main: wip", "stash@{1}: On main: spike"]);
      await user.keyboard("spike{Enter}");
      expect(optionNames()).toEqual(["Apply Stash", "Pop Stash", "Drop Stash…"]);
      await user.keyboard("drop{Enter}");
      await waitFor(() => expect(planStashDrop).toHaveBeenCalledWith("/r/a", 1, second));
    });

    it("lists a disabled Action with its reason, and goes back a step at a time", async () => {
      const user = userEvent.setup();
      renderPalette();
      await pickRef(user, "Branch…", "main");
      const del = options().find((o) => o.textContent?.includes("Delete main…"));
      expect(del).toHaveAttribute("aria-disabled", "true");
      expect(del).toHaveTextContent(
        "The checked-out branch can't be deleted. Check out another branch first.",
      );
      await user.click(del as HTMLElement);
      expect(planDeleteBranch).not.toHaveBeenCalled();
      expect(usePalette.getState().step).toBe("target");

      await user.click(combobox());
      await user.keyboard("{Backspace}");
      expect(usePalette.getState().step).toBe("branch");
      expect(optionNames()).toContain("feat");
      await user.keyboard("{Escape}");
      expect(usePalette.getState().step).toBe("actions");
      await user.keyboard("{Escape}");
      expect(usePalette.getState().step).toBeNull();
    });

    it("lists tags for Tag…, and says so when the picked ref is gone", async () => {
      const client = createQueryClient();
      const user = userEvent.setup();
      renderPalette(client);
      await pickRef(user, "Tag…", "v1");
      expect(optionNames()).toEqual([
        "Check Out v1.0 (Detached)",
        "Create Branch Here…",
        "Delete Tag v1.0",
      ]);
      vi.mocked(getRefs).mockResolvedValue(refs({ tags: [] }));
      await act(() => client.invalidateQueries({ queryKey: ["refs"] }));
      await waitFor(() => expect(options()).toHaveLength(0));
      expect(screen.getByText("v1.0 no longer exists.")).toBeInTheDocument();
    });
  });

  it("turns the Command Preview back on from the palette, in every state", async () => {
    useSettings.setState({ showCommandPreview: false });
    const user = userEvent.setup();
    const { unmount } = renderPalette();
    await openPalette(user);
    const toggle = () =>
      options().find((o) => o.textContent?.includes("Show Command Preview Before Running"));
    expect(toggle()).toHaveAttribute("aria-checked", "false");
    await user.click(toggle() as HTMLElement);
    expect(useSettings.getState().showCommandPreview).toBe(true);
    expect(await screen.findByText("Command Preview is on.")).toBeInTheDocument();

    await openPalette(user);
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    await user.click(toggle() as HTMLElement);
    expect(useSettings.getState().showCommandPreview).toBe(false);
    expect(await screen.findByText("Command Preview is off.")).toBeInTheDocument();
    unmount();

    // With no repository open too.
    useTabs.setState({ tabs: [], activeId: null, restoring: false, newTab: null });
    renderPalette();
    await user.keyboard("{Control>}k{/Control}");
    await screen.findByRole("combobox");
    expect(toggle()).toHaveAttribute("aria-checked", "false");
  });

  it("lists Settings… and opens the Settings dialog", async () => {
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);
    const row = options().find((o) => o.textContent?.includes("Settings…"));
    expect(row).toBeDefined();
    await user.click(row as HTMLElement);
    expect(useSettingsDialog.getState().open).toBe(true);
    useSettingsDialog.getState().hide();
  });

  it("offers only app Actions with no repository open", async () => {
    useTabs.setState({ tabs: [], activeId: null, restoring: false, newTab: null });
    const user = userEvent.setup();
    renderPalette();
    await user.keyboard("{Control>}k{/Control}");
    await screen.findByRole("combobox");
    expect(optionNames()).toEqual([
      "Open Repository…",
      "Clone Repository…",
      "New Repository…",
      "Show or Hide Command Log",
      "Show Command Preview Before Running",
      "Settings…",
      "ggit Tutorial",
    ]);
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
    expect(useCommandLog.getState().open).toBe(true);
  });

  it("opens the Clone and New Repository dialogs from a Repository Tab", async () => {
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);
    await user.click(
      options().find((o) => o.textContent?.includes("Clone Repository…")) as HTMLElement,
    );
    expect(useRepoDialogs.getState().current).toEqual({ kind: "clone", fromNewTab: false });
    await openPalette(user);
    await user.click(
      options().find((o) => o.textContent?.includes("New Repository…")) as HTMLElement,
    );
    expect(useRepoDialogs.getState().current).toEqual({ kind: "init", fromNewTab: false });
  });

  it("lists Open Repository… and New Tab with their shortcuts in a Repository Tab", async () => {
    const user = userEvent.setup();
    renderPalette();
    await openPalette(user);
    const open = options().find((o) => o.textContent?.includes("Open Repository…"));
    expect(open?.querySelector("kbd")).toHaveTextContent("Ctrl+O");
    const newTab = options().find((o) => o.textContent?.includes("New Tab"));
    expect(newTab?.querySelector("kbd")).toHaveTextContent("Ctrl+T");

    vi.mocked(pickDirectory).mockResolvedValue(null);
    await user.click(open as HTMLElement);
    await waitFor(() => expect(pickDirectory).toHaveBeenCalledTimes(1));
  });

  it("offers New Tab and Open Repository… in the New Tab", async () => {
    useTabs.getState().openNewTab();
    const user = userEvent.setup();
    renderPalette();
    await user.keyboard("{Control>}k{/Control}");
    await screen.findByRole("combobox");
    expect(optionNames()).toEqual([
      "Open Repository…",
      "Clone Repository…",
      "New Repository…",
      "New Tab",
      "Show or Hide Command Log",
      "Show Command Preview Before Running",
      "Settings…",
      "ggit Tutorial",
    ]);
  });
});
