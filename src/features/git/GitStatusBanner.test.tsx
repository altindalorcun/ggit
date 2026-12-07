import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initI18n } from "../../i18n";
import type { AppInfo } from "../../ipc/bindings/AppInfo";
import { appInfo, reprobeGit } from "../../ipc/commands";
import { GitStatusBanner } from "./GitStatusBanner";
import { resetGitReadiness, useGitReady } from "./useGitReady";

vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const info = (gitStatus: AppInfo["gitStatus"]): AppInfo => ({
  appVersion: "0.1.0",
  gitStatus,
  gitVersion:
    gitStatus === "ready" ? "2.47.0" : gitStatus === "tooOld" ? "git version 2.24.1" : null,
  platform: "macos",
});

function Status() {
  const { status, ready } = useGitReady();
  return <output data-testid="git">{`${status}:${String(ready)}`}</output>;
}

describe("GitStatusBanner", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    resetGitReadiness();
    vi.mocked(appInfo).mockReset();
    vi.mocked(reprobeGit).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("says git is missing and retries the probe", async () => {
    vi.mocked(appInfo).mockResolvedValue(info("missing"));
    vi.mocked(reprobeGit).mockResolvedValue(info("ready"));
    const user = userEvent.setup();
    render(
      <>
        <GitStatusBanner />
        <Status />
      </>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Git was not found. ggit needs Git installed.");
    expect(screen.getByTestId("git")).toHaveTextContent("missing:false");

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(reprobeGit).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId("git")).toHaveTextContent("ready:true"));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("says git is too old, with its version, and retries the probe", async () => {
    vi.mocked(appInfo).mockResolvedValue(info("tooOld"));
    vi.mocked(reprobeGit).mockResolvedValue(info("ready"));
    const user = userEvent.setup();
    render(
      <>
        <GitStatusBanner />
        <Status />
      </>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Git 2.24.1 is too old. ggit needs Git 2.30 or newer.");
    expect(screen.getByTestId("git")).toHaveTextContent("tooOld:false");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByTestId("git")).toHaveTextContent("ready:true"));
  });

  it("shows nothing once git is ready", async () => {
    vi.mocked(appInfo).mockResolvedValue(info("ready"));
    render(
      <>
        <GitStatusBanner />
        <Status />
      </>,
    );
    await waitFor(() => expect(screen.getByTestId("git")).toHaveTextContent("ready:true"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Checking Git…")).not.toBeInTheDocument();
  });

  it("reads app info once and polls only while probing, with backoff", async () => {
    vi.useFakeTimers();
    vi.mocked(appInfo).mockResolvedValue(info("probing"));
    render(
      <>
        <GitStatusBanner />
        <Status />
        <Status />
      </>,
    );
    await act(async () => {});
    expect(appInfo).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(249));
    expect(appInfo).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Checking Git…")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(appInfo).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(appInfo).toHaveBeenCalledTimes(3);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(appInfo).toHaveBeenCalledTimes(4);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(appInfo).toHaveBeenCalledTimes(5);

    vi.mocked(appInfo).mockResolvedValue(info("ready"));
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(appInfo).toHaveBeenCalledTimes(6);
    expect(screen.getAllByTestId("git")[0]).toHaveTextContent("ready:true");

    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(appInfo).toHaveBeenCalledTimes(6);
  });

  it("stops re-checking when the last subscriber unmounts, and resumes on the next", async () => {
    vi.useFakeTimers();
    vi.mocked(appInfo).mockResolvedValue(info("probing"));
    const first = render(<Status />);
    await act(async () => {});
    expect(appInfo).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(appInfo).toHaveBeenCalledTimes(2);

    first.unmount();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(appInfo).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    vi.mocked(appInfo).mockResolvedValue(info("ready"));
    render(<Status />);
    await act(async () => {});
    expect(appInfo).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId("git")).toHaveTextContent("ready:true");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(appInfo).toHaveBeenCalledTimes(3);
  });

  it("does not read again on a later mount once git is settled", async () => {
    vi.mocked(appInfo).mockResolvedValue(info("ready"));
    const first = render(<Status />);
    await waitFor(() => expect(screen.getByTestId("git")).toHaveTextContent("ready:true"));
    first.unmount();
    render(<Status />);
    expect(screen.getByTestId("git")).toHaveTextContent("ready:true");
    expect(appInfo).toHaveBeenCalledTimes(1);
  });
});
