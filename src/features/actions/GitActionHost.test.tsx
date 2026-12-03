import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initI18n } from "../../i18n";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { RiskyConsequence } from "../../ipc/bindings/RiskyConsequence";
import { GitActionHost } from "./GitActionHost";
import { useGitActionStore } from "./useGitAction";

function show(risky: RiskyConsequence) {
  const plan: OpPlanView = {
    planId: "p",
    commands: [{ args: ["branch", "-D", "x"], stdinPreview: null }],
    risky,
  };
  act(() =>
    useGitActionStore.setState({ pending: { plan, run: vi.fn(async () => {}), cancel: vi.fn() } }),
  );
  return screen.getByRole("alertdialog");
}

describe("GitActionHost risky dialog", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    useGitActionStore.setState({ pending: null, busy: false });
  });

  it("escapes bidi and control characters in file names", () => {
    render(<GitActionHost />);
    const dialog = show({ kind: "discardChanges", revert: ["a‮b.txt"], delete: ["c\nd"] });
    expect(dialog).toHaveTextContent("a\\u202eb.txt");
    expect(dialog).toHaveTextContent("c\\nd");
    expect(dialog.textContent).not.toContain("‮");
  });

  it("escapes hidden characters in branch names, in the title too", () => {
    render(<GitActionHost />);
    const dialog = show({ kind: "deleteBranch", name: "fe‮at", uniqueCommits: 3 });
    expect(within(dialog).getByRole("heading")).toHaveTextContent("Delete branch fe\\u202eat?");
    expect(dialog.textContent).not.toContain("‮");
  });

  it("titles and labels each consequence; never Discard on a branch delete", () => {
    const cases: [RiskyConsequence, string, string][] = [
      [{ kind: "discardChanges", revert: ["a"], delete: [] }, "Discard changes?", "Discard"],
      [{ kind: "discardHunk", path: "a", lines: 2 }, "Discard changes?", "Discard"],
      [
        { kind: "deleteBranch", name: "feat", uniqueCommits: 0 },
        "Delete branch feat?",
        "Delete branch",
      ],
      [
        { kind: "leaveCommits", count: 2, head: "abc1234" },
        "Leave commits behind?",
        "Check out anyway",
      ],
      [{ kind: "dropStash", index: 0, message: "wip", files: 1 }, "Drop stash?", "Drop stash"],
      [{ kind: "abortMerge", changed: 1, conflicted: 1 }, "Abort merge?", "Abort merge"],
      [
        { kind: "overwriteRemote", remote: "origin", branch: "main", commits: 1 },
        "Overwrite the remote branch?",
        "Force push",
      ],
      [{ kind: "abortRebase", changed: 1, conflicted: 1 }, "Abort rebase?", "Abort rebase"],
    ];
    for (const [risky, title, confirm] of cases) {
      const { unmount } = render(<GitActionHost />);
      const dialog = show(risky);
      expect(within(dialog).getByRole("heading"), risky.kind).toHaveTextContent(title);
      expect(within(dialog).getByRole("button", { name: confirm })).toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
      act(() => useGitActionStore.setState({ pending: null }));
      unmount();
    }
  });

  describe("focus when cancelled", () => {
    function pendingWith(risky: RiskyConsequence | null, resolver: () => HTMLElement | null) {
      const plan: OpPlanView = {
        planId: "p",
        commands: [{ args: ["branch", "-D", "x"], stdinPreview: null }],
        risky,
      };
      // Like the real action, `cancel` settles the action, which clears `pending`.
      const cancel = vi.fn(() => useGitActionStore.setState({ pending: null }));
      act(() =>
        useGitActionStore.setState({
          pending: { plan, run: vi.fn(async () => {}), cancel, returnFocus: resolver },
        }),
      );
    }

    it("returns to the opener, not the resolver, when a Risky dialog is cancelled", async () => {
      const user = userEvent.setup();
      const other = document.createElement("button");
      document.body.append(other);
      const resolver = vi.fn(() => other);
      render(<button>Opener</button>);
      render(<GitActionHost />);
      const opener = screen.getByRole("button", { name: "Opener" });
      opener.focus();
      pendingWith({ kind: "abortMerge", changed: 1, conflicted: 0 }, resolver);
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(opener).toHaveFocus());
      expect(resolver).not.toHaveBeenCalled();
      other.remove();
    });

    it("returns to the opener, not the resolver, when a Command Preview is escaped", async () => {
      const user = userEvent.setup();
      const other = document.createElement("button");
      document.body.append(other);
      const resolver = vi.fn(() => other);
      render(<button>Opener</button>);
      render(<GitActionHost />);
      const opener = screen.getByRole("button", { name: "Opener" });
      opener.focus();
      pendingWith(null, resolver);
      await screen.findByRole("dialog");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(opener).toHaveFocus());
      expect(resolver).not.toHaveBeenCalled();
      other.remove();
    });
  });
});
