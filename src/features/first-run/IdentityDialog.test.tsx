import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { Toaster, TooltipProvider, toast } from "../../design/primitives";
import { initI18n } from "../../i18n";
import { appInfo, getIdentity, planSetIdentity, reprobeGit } from "../../ipc/commands";
import { runDetachedPlan } from "../../ipc/repo";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { useSettings } from "../settings/store";
import { IdentityDialog } from "./IdentityDialog";
import { IDENTITY_KEY } from "./useIdentity";

vi.mock("../../ipc/repo", () => ({ runDetachedPlan: vi.fn() }));
vi.mock("../../ipc/commands", () => ({
  appInfo: vi.fn(),
  reprobeGit: vi.fn(),
  getIdentity: vi.fn(),
  planSetIdentity: vi.fn(),
}));

const onClose = vi.fn();
const PLAN = { planId: "p1", commands: [], risky: null };

function renderDialog(initial?: { name: string | null; email: string | null }) {
  const client: QueryClient = createQueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <IdentityDialog open onClose={onClose} initial={initial} />
        <GitActionHost />
        <Toaster dismissLabel="Dismiss" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { invalidate, user: userEvent.setup() };
}

const nameField = () => screen.getByRole("textbox", { name: "Name" });
const emailField = () => screen.getByRole("textbox", { name: "Email" });
const save = () => screen.getByRole("button", { name: "Save" });

describe("IdentityDialog", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(async () => {
    vi.resetAllMocks();
    resetGitReadiness();
    act(() => toast.dismiss());
    localStorage.clear();
    useGitActionStore.setState({ pending: null, busy: false });
    useSettings.setState({ showCommandPreview: false });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "git version 2.47.0",
      platform: "macos",
    });
    vi.mocked(reprobeGit).mockResolvedValue(await appInfo());
    vi.mocked(getIdentity).mockResolvedValue({ name: null, email: null });
  });

  it("prefills the fields from the current identity", async () => {
    vi.mocked(getIdentity).mockResolvedValue({ name: "Ada", email: "ada@example.com" });
    renderDialog();
    await waitFor(() => expect(nameField()).toHaveValue("Ada"));
    expect(emailField()).toHaveValue("ada@example.com");
  });

  it("flags angle brackets inline and disables Save", async () => {
    const { user } = renderDialog();
    await user.type(nameField(), "x <y>");
    await user.type(emailField(), "a@b.c");
    expect(await screen.findByText("Name can't contain < or >.")).toBeInTheDocument();
    expect(nameField()).toBeInvalid();
    expect(save()).toBeDisabled();
  });

  it("only notes, never blocks, an email without @", async () => {
    const { user } = renderDialog();
    await user.type(nameField(), "Ada");
    await user.type(emailField(), "ada");
    expect(await screen.findByText(/doesn't look like an email address/)).toBeInTheDocument();
    expect(save()).toBeEnabled();
  });

  it("plans, runs, refreshes the identity and reports success", async () => {
    vi.mocked(planSetIdentity).mockResolvedValue(PLAN);
    vi.mocked(runDetachedPlan).mockResolvedValue({ repoPath: null });
    const { user, invalidate } = renderDialog();
    await user.type(nameField(), "Ada");
    await user.type(emailField(), "ada@example.com");
    await user.click(save());
    await waitFor(() => expect(planSetIdentity).toHaveBeenCalledWith("Ada", "ada@example.com"));
    await waitFor(() => expect(runDetachedPlan).toHaveBeenCalledWith("p1"));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: IDENTITY_KEY }));
    expect(await screen.findByText("Identity saved")).toBeInTheDocument();
    expect(onClose).toHaveBeenCalled();
  });

  it("goes through the Command Preview when it is on", async () => {
    useSettings.setState({ showCommandPreview: true });
    vi.mocked(planSetIdentity).mockResolvedValue({
      planId: "p1",
      commands: [{ args: ["config", "--global", "user.name", "Ada"], stdinPreview: null }],
      risky: null,
    });
    vi.mocked(runDetachedPlan).mockResolvedValue({ repoPath: null });
    const { user } = renderDialog();
    await user.type(nameField(), "Ada");
    await user.type(emailField(), "ada@example.com");
    await user.click(save());
    const preview = await screen.findByRole("dialog", { name: "Run this Git command?" });
    expect(runDetachedPlan).not.toHaveBeenCalled();
    await user.click(within(preview).getByRole("button", { name: "Run" }));
    await waitFor(() => expect(runDetachedPlan).toHaveBeenCalledWith("p1"));
  });

  it("shows a backend invalidIdentity on the field it names", async () => {
    vi.mocked(planSetIdentity).mockRejectedValue({
      kind: "invalidIdentity",
      message: "invalid identity: email:whitespace",
    });
    const { user } = renderDialog();
    await user.type(nameField(), "Ada");
    await user.type(emailField(), "ada@example.com");
    await user.click(save());
    expect(await screen.findByText("Email can't contain spaces.")).toBeInTheDocument();
    expect(emailField()).toBeInvalid();
    expect(nameField()).toBeValid();
    expect(runDetachedPlan).not.toHaveBeenCalled();
  });

  it("refetches the identity after a failed run, since one value may have been written", async () => {
    vi.mocked(planSetIdentity).mockResolvedValue(PLAN);
    vi.mocked(runDetachedPlan).mockRejectedValue({ kind: "failed", message: "boom" });
    const { user, invalidate } = renderDialog();
    await user.type(nameField(), "Ada");
    await user.type(emailField(), "ada@example.com");
    await user.click(save());
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: IDENTITY_KEY }));
    expect(onClose).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});
