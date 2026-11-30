import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import { Toaster, toast } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { RepoChanged } from "../../ipc/bindings/RepoChanged";
import { summaryFor } from "../../test/summary";
import { graphGenerationOf, resetRepoGenerations } from "./generation";
import { resetWatchFailedToasts, useRepoEvents } from "./useRepoEvents";

function Events() {
  useRepoEvents();
  return <Toaster dismissLabel="Dismiss" />;
}

const changed = (over: Partial<RepoChanged> = {}): RepoChanged => ({
  repoId: "/r/ev",
  generation: 4,
  graphGeneration: 2,
  refs: false,
  worktree: true,
  config: false,
  ...over,
});

/** Emits until the asynchronously registered listener has seen it. */
async function emitUntil(event: string, payload: unknown, seen: () => boolean) {
  await waitFor(async () => {
    if (!seen()) await act(() => emit(event, payload));
    expect(seen()).toBe(true);
  });
}

describe("useRepoEvents", () => {
  const ipc = vi.fn();

  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    ipc.mockReset();
    mockIPC(ipc, { shouldMockEvents: true });
    queryClient.clear();
    resetRepoGenerations();
    resetWatchFailedToasts();
    useTabs.setState({ tabs: [], activeId: null, restoring: false });
  });

  afterEach(() => {
    act(() => toast.dismiss());
    cleanup();
    clearMocks();
  });

  it("invalidates the repository's queries on repo-changed", async () => {
    queryClient.setQueryData(["status", "/r/ev"], { entries: [] });
    render(<Events />);
    await emitUntil(
      "repo-changed",
      changed(),
      () => queryClient.getQueryState(["status", "/r/ev"])?.isInvalidated === true,
    );

    queryClient.setQueryData(["graph", "/r/ev", 0, 0], { rows: [] });
    await act(() => emit("repo-changed", changed({ refs: true, graphGeneration: 3 })));
    expect(graphGenerationOf("/r/ev")).toBe(3);
    expect(queryClient.getQueryData(["graph", "/r/ev", 0, 0])).toBeUndefined();
  });

  it("toasts a watch failure once per repository, with a Refresh action", async () => {
    useTabs.getState().openTab(summaryFor("/r/ev"));
    ipc.mockImplementation((cmd: string) =>
      cmd === "refresh_repository" ? changed({ refs: true, graphGeneration: 9 }) : undefined,
    );
    const user = userEvent.setup();
    render(<Events />);
    const message = "Changes made outside ggit to ev won't show up until you refresh.";
    await emitUntil(
      "repo-watch-failed",
      { repoId: "/r/ev", message: "inotify limit" },
      () => screen.queryByText(message) !== null,
    );
    await act(() => emit("repo-watch-failed", { repoId: "/r/ev", message: "again" }));
    expect(screen.getAllByText(message)).toHaveLength(1);

    const item = screen.getByText(message).closest("li");
    if (!item) throw new Error("toast not found");
    await user.click(within(item).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(ipc).toHaveBeenCalledWith("refresh_repository", { id: "/r/ev" }));
    await waitFor(() => expect(graphGenerationOf("/r/ev")).toBe(9));
    await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
  });

  it("toasts a failed Refresh with git's message under Details", async () => {
    useTabs.getState().openTab(summaryFor("/r/ev"));
    ipc.mockImplementation((cmd: string) => {
      if (cmd === "refresh_repository") {
        throw { kind: "notARepository", message: "not a git repository: /r/ev" };
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<Events />);
    const message = "Changes made outside ggit to ev won't show up until you refresh.";
    await emitUntil(
      "repo-watch-failed",
      { repoId: "/r/ev", message: "inotify limit" },
      () => screen.queryByText(message) !== null,
    );
    const item = screen.getByText(message).closest("li");
    if (!item) throw new Error("toast not found");
    await user.click(within(item).getByRole("button", { name: "Refresh" }));
    const failure = await screen.findByText("This folder is no longer a Git repository.");
    const toastItem = failure.closest("li");
    if (!toastItem) throw new Error("error toast not found");
    await user.click(within(toastItem).getByRole("button", { name: "Details" }));
    expect(within(toastItem).getByText("not a git repository: /r/ev")).toBeVisible();
  });
});
