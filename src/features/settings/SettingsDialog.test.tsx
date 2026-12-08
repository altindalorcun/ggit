import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import { TooltipProvider } from "../../design/primitives";
import { initI18n } from "../../i18n";
import { useIdentityDialog } from "../first-run/useIdentity";
import { SettingsDialog } from "./SettingsDialog";
import { useSettings } from "./store";

const repo = vi.hoisted(() => ({ pickDirectory: vi.fn(), getMergetoolConfig: vi.fn() }));
vi.mock("../../ipc/repo", () => repo);
vi.mock("../../ipc/commands", () => ({
  getIdentity: vi.fn(async () => ({ name: "Ada", email: "ada@example.com" })),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTheme: vi.fn().mockResolvedValue(undefined) }),
}));

function renderDialog() {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <TooltipProvider>
        <SettingsDialog open onClose={() => {}} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("SettingsDialog", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(async () => {
    await i18next.changeLanguage("en");
    localStorage.clear();
    useSettings.setState({
      language: "system",
      theme: "system",
      showCommandPreview: true,
      editorCommand: "",
      mergetool: "gitConfig",
      cloneDirectory: null,
    });
    useIdentityDialog.setState({ open: false, onSaved: null });
  });

  it("switches its own title when the language changes", async () => {
    const user = userEvent.setup();
    renderDialog();
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Türkçe" }));
    expect(await screen.findByRole("dialog", { name: "Ayarlar" })).toBeInTheDocument();
    expect(useSettings.getState().language).toBe("tr");
  });

  it("changes the theme from the segmented control", async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole("radio", { name: "Dark" }));
    expect(useSettings.getState().theme).toBe("dark");
    expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
  });

  it("toggles the Command Preview in the store", async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole("checkbox", { name: /Command Preview/ }));
    expect(useSettings.getState().showCommandPreview).toBe(false);
  });

  it("shows the identity and opens the identity dialog", async () => {
    const user = userEvent.setup();
    renderDialog();
    expect(await screen.findByText(/Ada/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit…" }));
    expect(useIdentityDialog.getState().open).toBe(true);
  });

  it("offers the git config mergetool", () => {
    renderDialog();
    const select = screen.getByRole("combobox", { name: "Mergetool" });
    expect(within(select).getByRole("option", { name: "From git config" })).toBeInTheDocument();
  });

  it("stores the external editor command", async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.type(screen.getByLabelText("External editor"), "code");
    expect(useSettings.getState().editorCommand).toBe("code");
  });

  it("chooses and clears the default clone folder", async () => {
    const user = userEvent.setup();
    repo.pickDirectory.mockResolvedValueOnce("/work");
    renderDialog();
    await user.click(screen.getByRole("button", { name: /Choose/ }));
    await waitFor(() => expect(useSettings.getState().cloneDirectory).toBe("/work"));
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(useSettings.getState().cloneDirectory).toBeNull();
    expect(screen.getByRole("button", { name: /Choose/ })).toHaveFocus();
  });
});
