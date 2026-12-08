import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider, Toaster } from "../design/primitives";
import { usePalette } from "../features/palette/store";
import { useSettingsDialog } from "../features/settings/useSettingsDialog";
import { launchTutorial } from "../features/tutorial/launch";
import { initI18n } from "../i18n";
import { revealLogFile } from "../ipc/commands";
import { HelpMenu } from "./HelpMenu";

vi.mock("../features/tutorial/launch", () => ({ launchTutorial: vi.fn() }));
vi.mock("../ipc/commands", () => ({ revealLogFile: vi.fn() }));

function mount() {
  return render(
    <TooltipProvider>
      <HelpMenu />
    </TooltipProvider>,
  );
}

describe("HelpMenu", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });
  beforeEach(() => {
    vi.mocked(launchTutorial).mockClear();
    vi.mocked(revealLogFile).mockReset();
    useSettingsDialog.setState({ open: false });
    usePalette.setState({ step: null });
  });

  it("has an accessible Help button listing Tutorial, Settings and the palette", async () => {
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole("button", { name: "Help" }));
    expect(screen.getByRole("menuitem", { name: /Settings…/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Command Palette/ })).toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: /ggit Tutorial/ }));
    expect(launchTutorial).toHaveBeenCalledTimes(1);
  });

  it("opens Settings and the palette", async () => {
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole("button", { name: "Help" }));
    await user.click(screen.getByRole("menuitem", { name: /Settings…/ }));
    expect(useSettingsDialog.getState().open).toBe(true);
    await user.click(screen.getByRole("button", { name: "Help" }));
    await user.click(screen.getByRole("menuitem", { name: /Command Palette/ }));
    expect(usePalette.getState().step).not.toBeNull();
  });

  it("reveals the log file from Show Log File", async () => {
    vi.mocked(revealLogFile).mockResolvedValue(undefined);
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole("button", { name: "Help" }));
    await user.click(screen.getByRole("menuitem", { name: "Show Log File" }));
    expect(revealLogFile).toHaveBeenCalledTimes(1);
  });

  it("toasts the openFailed copy when revealing fails", async () => {
    vi.mocked(revealLogFile).mockRejectedValue({ kind: "openFailed", message: "no opener" });
    const user = userEvent.setup();
    render(
      <TooltipProvider>
        <HelpMenu />
        <Toaster dismissLabel="Dismiss" />
      </TooltipProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Help" }));
    await user.click(screen.getByRole("menuitem", { name: "Show Log File" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/couldn't open/));
  });
});
