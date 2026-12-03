import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTabs } from "../../app/store/tabs";
import { initI18n } from "../../i18n";
import type { AskpassPrompt } from "../../ipc/bindings/AskpassPrompt";
import { answerAskpass } from "../../ipc/commands";
import { onAskpassPrompt } from "../../ipc/events";
import { AskpassDialog, useAskpassQueue } from "./AskpassDialog";
import { useNetworkOps } from "./useNetworkOps";

vi.mock("../../ipc/commands", () => ({ answerAskpass: vi.fn() }));
vi.mock("../../ipc/events", () => ({ onAskpassPrompt: vi.fn() }));

let emit: (p: AskpassPrompt) => void = () => {};

const FINGERPRINT = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";

function prompt(over: Partial<AskpassPrompt>): AskpassPrompt {
  return {
    requestId: "r1",
    opId: "fetch",
    repoId: "/r/a",
    kind: "secret",
    prompt: "Password for 'https://me@example.com': ",
    ...over,
  };
}

describe("AskpassDialog", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    useAskpassQueue.setState({ queue: [] });
    vi.mocked(answerAskpass).mockReset();
    vi.mocked(answerAskpass).mockResolvedValue();
    vi.mocked(onAskpassPrompt).mockImplementation(async (cb) => {
      emit = cb;
      return () => {};
    });
    useTabs.setState({
      tabs: [{ id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "website" }],
      activeId: "tab:/r/a",
    });
    useNetworkOps.setState({
      ops: { fetch: { planId: "fetch", repoId: "/r/a", kind: "fetch", progress: null } },
    });
  });

  async function renderDialog() {
    render(<AskpassDialog />);
    await waitFor(() => expect(onAskpassPrompt).toHaveBeenCalled());
  }

  it("sends a typed password once, and never shows it again", async () => {
    const user = userEvent.setup();
    await renderDialog();
    act(() => emit(prompt({})));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Fetch in website is asking:");
    expect(dialog).toHaveTextContent("Password for 'https://me@example.com':");
    const field = within(dialog).getByLabelText("Password");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveAttribute("autocomplete", "off");

    await user.type(field, "hunter2");
    await user.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(answerAskpass).toHaveBeenCalledWith("r1", "hunter2");
    expect(field).toHaveValue("");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // The next prompt starts empty.
    act(() => emit(prompt({ requestId: "r2" })));
    const again = await screen.findByRole("dialog");
    expect(within(again).getByLabelText("Password")).toHaveValue("");
  });

  it("spells out hidden characters in the tab name", async () => {
    useTabs.setState({
      tabs: [{ id: "tab:/r/a", repoId: "/r/a", path: "/r/a", name: "web\u202esite" }],
      activeId: "tab:/r/a",
    });
    await renderDialog();
    act(() => emit(prompt({})));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Fetch in web\\u202esite is asking:");
  });

  it("names a clone, which has no Repository Tab, by its label", async () => {
    useNetworkOps.setState({
      ops: {
        c1: { planId: "c1", repoId: null, kind: "clone", label: "Cloning repo", progress: null },
      },
    });
    await renderDialog();
    act(() => emit(prompt({ opId: "c1", repoId: null })));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Cloning repo is asking:");
  });

  it("answers nothing (null) on Esc, and clears what was typed", async () => {
    const user = userEvent.setup();
    await renderDialog();
    act(() => emit(prompt({})));
    const dialog = await screen.findByRole("dialog");
    const field = within(dialog).getByLabelText("Password");
    await user.type(field, "secret");
    await user.keyboard("{Escape}");
    expect(answerAskpass).toHaveBeenCalledWith("r1", null);
    expect(field).toHaveValue("");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("asks a username in the clear", async () => {
    const user = userEvent.setup();
    await renderDialog();
    act(() => emit(prompt({ kind: "text", prompt: "Username for 'https://example.com': " })));
    const dialog = await screen.findByRole("dialog");
    const field = within(dialog).getByLabelText("Username");
    expect(field).toHaveAttribute("type", "text");
    await user.type(field, "me{Enter}");
    expect(answerAskpass).toHaveBeenCalledWith("r1", "me");
  });

  it("shows a host-key question in full, the fingerprint monospaced", async () => {
    const user = userEvent.setup();
    await renderDialog();
    act(() =>
      emit(
        prompt({
          kind: "confirm",
          prompt:
            "The authenticity of host 'example.com' can't be established.\n" +
            `ED25519 key fingerprint is ${FINGERPRINT}.\n` +
            "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
        }),
      ),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("The authenticity of host 'example.com'");
    const code = within(dialog).getByText(FINGERPRINT);
    expect(code.tagName).toBe("CODE");
    expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Accept" }));
    expect(answerAskpass).toHaveBeenCalledWith("r1", "yes");
  });

  it("rejects a host key with no", async () => {
    const user = userEvent.setup();
    await renderDialog();
    act(() => emit(prompt({ kind: "confirm", prompt: "Continue (yes/no)? " })));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Reject" }));
    expect(answerAskpass).toHaveBeenCalledWith("r1", "no");
  });

  it("escapes hidden characters in the prompt", async () => {
    await renderDialog();
    act(() => emit(prompt({ prompt: "Password for 'evil‮txt.exe': " })));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("evil\\u202etxt.exe");
  });

  it("asks queued prompts one at a time", async () => {
    const user = userEvent.setup();
    await renderDialog();
    act(() => {
      emit(prompt({ requestId: "a", kind: "text", prompt: "Username: " }));
      emit(prompt({ requestId: "b", prompt: "Password: " }));
    });
    const first = await screen.findByRole("dialog");
    await user.type(within(first).getByLabelText("Username"), "me{Enter}");
    expect(answerAskpass).toHaveBeenCalledWith("a", "me");
    await waitFor(() => expect(screen.getByLabelText("Password")).toBeInTheDocument());
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("drops a prompt whose operation ended", async () => {
    await renderDialog();
    act(() => emit(prompt({})));
    await screen.findByRole("dialog");
    act(() => useNetworkOps.getState().finish("fetch"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});
