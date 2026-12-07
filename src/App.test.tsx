import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import App from "./App";
import { toast } from "./design/primitives";
import { useCommandLog } from "./features/command-log/store";
import { initI18n } from "./i18n";
import type { CommandLogEntry } from "./ipc/bindings/CommandLogEntry";

const sample: CommandLogEntry = {
  id: 7,
  cwd: "/repo",
  args: ["log"],
  startedAtMs: 0,
  durationMs: 3,
  exitCode: 0,
  stdout: "",
  stderr: "",
  repoId: null,
  stdoutTruncated: false,
  stderrTruncated: false,
};

let backlog: CommandLogEntry[] = [];

describe("App", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    backlog = [];
    mockIPC(
      (cmd) => {
        if (cmd === "command_log_backlog") return backlog;
        if (cmd === "app_info") {
          return {
            appVersion: "0.1.0",
            gitStatus: "ready",
            gitVersion: "git version 2.47.0",
            platform: "macos",
          };
        }
        if (cmd === "get_identity") return { name: "Ada", email: "ada@example.com" };
        return undefined;
      },
      { shouldMockEvents: true },
    );
    useCommandLog.setState({ entries: [], open: false });
  });

  afterEach(() => {
    // Unmount (and unlisten) while the IPC mocks still exist.
    cleanup();
    clearMocks();
  });

  it("launches into the Welcome Screen", () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "Welcome to ggit" })).toBeInTheDocument();
  });

  it("shows toasts", async () => {
    render(<App />);
    act(() => {
      toast("Saved it");
    });
    expect(await screen.findByText("Saved it")).toBeInTheDocument();
  });

  it("appends command-log events to the store", async () => {
    render(<App />);
    // Subscription resolves asynchronously; emit until it lands exactly once.
    await waitFor(async () => {
      if (useCommandLog.getState().entries.length === 0) {
        await act(() => emit("command-log", sample));
      }
      expect(useCommandLog.getState().entries).toEqual([sample]);
    });
  });

  it("stops listening after unmount", async () => {
    const { unmount } = render(<App />);
    await waitFor(async () => {
      if (useCommandLog.getState().entries.length === 0) {
        await act(() => emit("command-log", sample));
      }
      expect(useCommandLog.getState().entries).toHaveLength(1);
    });
    unmount();
    await emit("command-log", { ...sample, id: 8 });
    expect(useCommandLog.getState().entries).toHaveLength(1);
  });

  it("shows an entry emitted before the subscription, from the backlog", async () => {
    backlog = [{ ...sample, id: 1, args: ["--version"] }];
    render(<App />);
    await waitFor(() => expect(useCommandLog.getState().entries.map((e) => e.id)).toEqual([1]));
  });

  it("shows an entry delivered by both the event and the backlog once", async () => {
    backlog = [sample];
    render(<App />);
    await waitFor(async () => {
      await act(() => emit("command-log", sample));
      expect(useCommandLog.getState().entries).toEqual([sample]);
    });
    await act(() => emit("command-log", sample));
    expect(useCommandLog.getState().entries).toHaveLength(1);
  });
});
