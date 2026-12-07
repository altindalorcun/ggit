import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { isMac, isWindows } from "../../design/platform";
import { Toaster, toast } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { GitStatus } from "../../ipc/bindings/GitStatus";
import type { Identity } from "../../ipc/bindings/Identity";
import { appInfo, getIdentity, reprobeGit } from "../../ipc/commands";
import { resetGitReadiness } from "../git/useGitReady";
import { useIdentityDialog } from "./useIdentity";
import { SetupStep } from "./SetupStep";

vi.mock("../../ipc/commands", () => ({
  appInfo: vi.fn(),
  reprobeGit: vi.fn(),
  getIdentity: vi.fn(),
}));
vi.mock("../../design/platform", () => ({
  isMac: vi.fn(() => true),
  isWindows: vi.fn(() => false),
}));

function git(gitStatus: GitStatus, gitVersion: string | null = "git version 2.47.0") {
  vi.mocked(appInfo).mockResolvedValue({
    appVersion: "0.1.0",
    gitStatus,
    gitVersion,
    platform: "macos",
  });
}

function renderStep() {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <SetupStep />
      <Toaster dismissLabel="Dismiss" />
    </QueryClientProvider>,
  );
}

describe("SetupStep", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(isMac).mockReturnValue(true);
    vi.mocked(isWindows).mockReturnValue(false);
    resetGitReadiness();
    act(() => toast.dismiss());
    useIdentityDialog.setState({ open: false });
    vi.mocked(getIdentity).mockResolvedValue({ name: "Ada", email: "ada@example.com" });
  });

  it("missing git on macOS offers both install commands and Retry", async () => {
    git("missing", null);
    vi.mocked(reprobeGit).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "git version 2.47.0",
      platform: "macos",
    });
    const user = userEvent.setup();
    renderStep();
    expect(await screen.findByText("Git was not found")).toBeInTheDocument();
    expect(screen.getByText("xcode-select --install")).toBeInTheDocument();
    expect(screen.getByText("brew install git")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy xcode-select --install" }));
    await expect(navigator.clipboard.readText()).resolves.toBe("xcode-select --install");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(reprobeGit).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("Git was not found")).not.toBeInTheDocument());
  });

  it("missing git on Linux offers apt", async () => {
    vi.mocked(isMac).mockReturnValue(false);
    git("missing", null);
    renderStep();
    expect(await screen.findByText("sudo apt install git")).toBeInTheDocument();
    expect(screen.queryByText("brew install git")).not.toBeInTheDocument();
  });

  it("a git that is too old says which version was found", async () => {
    git("tooOld", "git version 2.24.1 (Apple Git-1)");
    renderStep();
    expect(await screen.findByText(/Git 2\.24\.1 is too old/)).toBeInTheDocument();
    expect(screen.getByText("brew install git")).toBeInTheDocument();
  });

  it("with git ready and no identity, offers to set it up", async () => {
    git("ready");
    vi.mocked(getIdentity).mockResolvedValue({ name: null, email: null } satisfies Identity);
    const user = userEvent.setup();
    renderStep();
    expect(await screen.findByText("Tell Git who you are")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Set Up Identity…" }));
    expect(useIdentityDialog.getState().open).toBe(true);
  });

  it("a half-set identity still counts as incomplete", async () => {
    git("ready");
    vi.mocked(getIdentity).mockResolvedValue({ name: "Ada", email: null });
    renderStep();
    expect(await screen.findByText("Tell Git who you are")).toBeInTheDocument();
  });

  it("renders nothing when git is ready and the identity is complete", async () => {
    git("ready");
    const { container } = renderStep();
    await waitFor(() => expect(getIdentity).toHaveBeenCalled());
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector("section")).toBeNull();
    expect(screen.queryByText("Tell Git who you are")).not.toBeInTheDocument();
  });

  it("shows nothing while git is still being probed", async () => {
    git("probing", null);
    renderStep();
    await waitFor(() => expect(appInfo).toHaveBeenCalled());
    expect(screen.queryByText("Git was not found")).not.toBeInTheDocument();
    expect(screen.queryByText("Tell Git who you are")).not.toBeInTheDocument();
  });
});
