import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NEW_TAB_ID, useTabs } from "../../app/store/tabs";
import { toast, Toaster, TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import type { DetachedResult } from "../../ipc/bindings/DetachedResult";
import { appInfo } from "../../ipc/commands";
import {
  cancelPlan,
  checkUrl,
  openRepository,
  pickDirectory,
  planClone,
  runDetachedPlan,
} from "../../ipc/repo";
import { GitActionHost } from "../actions/GitActionHost";
import { useGitActionStore } from "../actions/useGitAction";
import { resetGitReadiness } from "../git/useGitReady";
import { useNetworkOps } from "../remotes/useNetworkOps";
import { useRecentRepos } from "../repo/recent";
import { useSettings } from "../settings/store";
import { summaryFor } from "../../test/summary";
import { CloneDialog } from "./CloneDialog";

vi.mock("../../ipc/repo", () => ({
  cancelPlan: vi.fn(),
  checkUrl: vi.fn(),
  closeRepository: vi.fn(),
  openRepository: vi.fn(),
  pickDirectory: vi.fn(),
  planClone: vi.fn(),
  runDetachedPlan: vi.fn(),
}));
vi.mock("../../ipc/commands", () => ({ appInfo: vi.fn(), reprobeGit: vi.fn() }));

const URL = "https://h/team/repo.git";
const plan = (planId: string) => ({
  planId,
  commands: [{ args: ["clone", "--progress", "--", URL, "/work/repo"], stdinPreview: null }],
  risky: null,
});

/** A `runDetachedPlan` that waits until the test settles it. */
function deferredRun() {
  let resolve!: (r: DetachedResult) => void;
  let reject!: (e: unknown) => void;
  vi.mocked(runDetachedPlan).mockImplementationOnce(
    () =>
      new Promise<DetachedResult>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
  );
  return { resolve: (r: DetachedResult) => resolve(r), reject: (e: unknown) => reject(e) };
}

const onClose = vi.fn();

function renderDialog(fromNewTab = false) {
  render(
    <TooltipProvider>
      <CloneDialog open fromNewTab={fromNewTab} onClose={onClose} />
      <GitActionHost />
      <Toaster dismissLabel="Dismiss" />
    </TooltipProvider>,
  );
  const dialog = screen.getByRole("dialog", { name: "Clone Repository" });
  return {
    dialog,
    url: within(dialog).getByLabelText("URL"),
    name: within(dialog).getByLabelText("Folder name"),
    clone: within(dialog).getByRole("button", { name: "Clone" }),
  };
}

/** Types the URL and picks `/work` as the location. */
async function fill(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, url = URL) {
  vi.mocked(pickDirectory).mockResolvedValueOnce("/work");
  await user.type(within(dialog).getByLabelText("URL"), url);
  await user.click(within(dialog).getByRole("button", { name: /Choose/ }));
  await within(dialog).findByText("/work");
}

describe("CloneDialog", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    vi.resetAllMocks();
    resetGitReadiness();
    act(() => toast.dismiss());
    localStorage.clear();
    useGitActionStore.setState({ pending: null, busy: false });
    useNetworkOps.setState({ ops: {} });
    useSettings.setState({ showCommandPreview: false });
    useTabs.setState({ tabs: [], activeId: null, restoring: false, newTab: null });
    useRecentRepos.setState({ items: [] });
    vi.mocked(appInfo).mockResolvedValue({
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "2.47.0",
      platform: "macos",
    });
    vi.mocked(checkUrl).mockImplementation(async (url) =>
      url.startsWith("-")
        ? { ok: false, reason: "leadingDash" }
        : { ok: url !== "", reason: url === "" ? "empty" : null },
    );
    vi.mocked(cancelPlan).mockResolvedValue();
    vi.mocked(planClone).mockResolvedValue(plan("p1"));
    vi.mocked(openRepository).mockImplementation(async (path) => summaryFor(path));
  });

  it("starts with the saved default clone folder as the location", () => {
    useSettings.setState({ cloneDirectory: "/saved/code" });
    const { dialog } = renderDialog();
    expect(within(dialog).getByText("/saved/code")).toBeInTheDocument();
    useSettings.setState({ cloneDirectory: null });
  });

  it("shows why an invalid URL can't be cloned, and keeps Clone disabled", async () => {
    const user = userEvent.setup();
    const { dialog, clone } = renderDialog();
    await fill(user, dialog, "-uhttps://h/x");
    expect(await within(dialog).findByText("A URL can't start with a dash.")).toBeVisible();
    expect(clone).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(planClone).not.toHaveBeenCalled();
  });

  it("names the folder after the URL's last segment and shows the destination", async () => {
    const user = userEvent.setup();
    const { dialog, name, clone } = renderDialog();
    await fill(user, dialog);
    expect(name).toHaveValue("repo");
    expect(within(dialog).getByText(/\/work\/repo/)).toBeVisible();
    await waitFor(() => expect(clone).toBeEnabled());
    // A name the user typed stays when the URL changes.
    await user.clear(name);
    await user.type(name, "mine");
    await user.type(within(dialog).getByLabelText("URL"), "x");
    expect(name).toHaveValue("mine");
  });

  it("leaves the folder name empty for a URL with credentials and no path", async () => {
    const user = userEvent.setup();
    const { dialog, name, clone } = renderDialog();
    await fill(user, dialog, "https://alice:s3cr3t@git.example.com");
    expect(name).toHaveValue("");
    expect(within(dialog).queryByText(/s3cr3t/)).not.toBeInTheDocument();
    expect(clone).toBeDisabled();
    await user.type(name, ".git");
    expect(within(dialog).getByText("A folder can't be named .git.")).toBeVisible();
    expect(clone).toBeDisabled();
    await user.clear(name);
    await user.type(name, "site");
    await waitFor(() => expect(clone).toBeEnabled());
    expect(within(dialog).getByText("Clones into /work/site")).toBeVisible();
  });

  it("clones through the Command Preview and opens the new Repository Tab", async () => {
    useSettings.setState({ showCommandPreview: true });
    vi.mocked(runDetachedPlan).mockResolvedValue({ repoPath: "/work/repo" });
    const user = userEvent.setup();
    const { dialog, clone } = renderDialog();
    await fill(user, dialog);
    await waitFor(() => expect(clone).toBeEnabled());
    await user.click(clone);
    await waitFor(() => expect(planClone).toHaveBeenCalledWith(URL, "/work/repo"));
    const preview = await screen.findByRole("dialog", { name: /Run this Git command/ });
    expect(runDetachedPlan).not.toHaveBeenCalled();
    await user.click(within(preview).getByRole("button", { name: "Run" }));
    await waitFor(() => expect(runDetachedPlan).toHaveBeenCalledWith("p1"));
    await waitFor(() => expect(openRepository).toHaveBeenCalledWith("/work/repo"));
    expect(useTabs.getState().tabs.map((t) => t.path)).toEqual(["/work/repo"]);
    expect(useTabs.getState().activeId).toBe("tab:/work/repo");
    expect(onClose).toHaveBeenCalled();
    expect(useNetworkOps.getState().ops).toEqual({});
  });

  it("replaces the New Tab it was opened from", async () => {
    useTabs.setState({
      tabs: [{ id: "tab:/a", repoId: "/a", path: "/a", name: "a" }],
      activeId: NEW_TAB_ID,
      newTab: { index: 0, returnTo: "tab:/a" },
    });
    vi.mocked(runDetachedPlan).mockResolvedValue({ repoPath: "/work/repo" });
    const user = userEvent.setup();
    const { dialog, clone } = renderDialog(true);
    await fill(user, dialog);
    await waitFor(() => expect(clone).toBeEnabled());
    await user.click(clone);
    await waitFor(() => expect(useTabs.getState().activeId).toBe("tab:/work/repo"));
    expect(useTabs.getState().tabs.map((t) => t.path)).toEqual(["/work/repo", "/a"]);
    expect(useTabs.getState().newTab).toBeNull();
  });

  it("shows progress while cloning; Cancel stops it and the form is editable again", async () => {
    const run = deferredRun();
    const user = userEvent.setup();
    const { dialog, url, clone } = renderDialog();
    await fill(user, dialog);
    await waitFor(() => expect(clone).toBeEnabled());
    await user.click(clone);
    await waitFor(() => expect(runDetachedPlan).toHaveBeenCalledWith("p1"));

    // Registered without a repository, so a credential prompt can name it.
    expect(useNetworkOps.getState().ops.p1).toMatchObject({
      repoId: null,
      kind: "clone",
      label: "Cloning repo",
    });
    act(() =>
      useNetworkOps.getState().progress("p1", {
        phase: "Receiving objects",
        percent: 45,
        text: "Receiving objects:  45% (9/20)",
      }),
    );
    expect(await within(dialog).findByText("Receiving objects · 45%")).toBeVisible();
    expect(url).toBeDisabled();

    const cancel = within(dialog).getByRole("button", { name: "Cancel Clone" });
    expect(cancel).toHaveFocus();
    await user.click(cancel);
    expect(cancelPlan).toHaveBeenCalledWith("p1");
    expect(await within(dialog).findByText("Cancelling…")).toBeVisible();
    await act(async () => run.reject({ kind: "cancelled", message: "" }));

    await waitFor(() => expect(url).toBeEnabled());
    expect(url).toHaveFocus();
    expect(within(dialog).getByRole("button", { name: "Clone" })).toBeEnabled();
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(useNetworkOps.getState().ops).toEqual({});
    expect(onClose).not.toHaveBeenCalled();
    expect(openRepository).not.toHaveBeenCalled();
  });

  it("shows destinationNotEmpty inline, at the folder name", async () => {
    vi.mocked(planClone).mockRejectedValue({
      kind: "destinationNotEmpty",
      message: "destination exists and is not empty",
    });
    const user = userEvent.setup();
    const { dialog, name, clone } = renderDialog();
    await fill(user, dialog);
    await waitFor(() => expect(clone).toBeEnabled());
    await user.click(clone);
    expect(
      await within(dialog).findByText(
        "The destination folder isn't empty. Choose an empty or new folder.",
      ),
    ).toBeVisible();
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveFocus();
    // Editing the name clears it.
    await user.type(name, "2");
    expect(name).not.toHaveAttribute("aria-invalid");
  });

  it("shows a failed clone inline with git's words under Details", async () => {
    vi.mocked(runDetachedPlan).mockRejectedValue({
      kind: "authFailed",
      message: "fatal: Authentication failed for 'https://h/‮team/'",
    });
    const user = userEvent.setup();
    const { dialog, url, clone } = renderDialog();
    await fill(user, dialog);
    await waitFor(() => expect(clone).toBeEnabled());
    await user.click(clone);
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Authentication failed. Check your credentials and try again.");
    expect(alert).toHaveTextContent("fatal: Authentication failed for 'https://h/\\u202eteam/'");
    expect(url).toBeEnabled();
    expect(url).toHaveFocus();
    expect(within(dialog).getByRole("button", { name: "Clone" })).toBeEnabled();
    expect(useNetworkOps.getState().ops).toEqual({});
  });
});
