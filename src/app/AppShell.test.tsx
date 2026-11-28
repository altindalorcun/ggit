import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isMac } from "../design/platform";
import { useCommandLog } from "../features/command-log/store";
import { summaryFor } from "../test/summary";
import { initI18n } from "../i18n";
import { AppShell } from "./AppShell";
import { useTabs } from "./store/tabs";

vi.mock("../design/platform", () => ({ isMac: vi.fn(() => false) }));

describe("AppShell", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  beforeEach(() => {
    useTabs.setState({ tabs: [], activeId: null, restoring: false });
    useCommandLog.setState({ entries: [], open: false });
  });

  afterEach(() => {
    vi.mocked(isMac).mockReset();
    vi.mocked(isMac).mockReturnValue(false);
  });

  it("shows the Welcome Screen and no sidebar when no tabs are open", () => {
    render(<AppShell />);
    expect(screen.getByRole("heading", { name: "Welcome to ggit" })).toBeInTheDocument();
    expect(screen.queryByTestId("sidebar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("detail")).not.toBeInTheDocument();
    expect(screen.getByTestId("toolbar")).toBeInTheDocument();
    expect(screen.getByTestId("main")).toBeInTheDocument();
  });

  it("shows sidebar and detail once a Repository Tab is open", () => {
    act(() => {
      useTabs.getState().openTab(summaryFor("/work/ggit"));
    });
    render(<AppShell />);
    expect(screen.getByTestId("sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("detail")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "ggit" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("heading", { name: "Welcome to ggit" })).not.toBeInTheDocument();
  });

  it("toggles the Command Log from the toolbar button", async () => {
    const user = userEvent.setup();
    render(<AppShell />);
    const toggle = screen.getByRole("button", { name: "Command Log" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("command-log")).not.toBeInTheDocument();

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("command-log")).toBeInTheDocument();
  });

  it("toggles the Command Log with Ctrl+J off macOS", async () => {
    vi.mocked(isMac).mockReturnValue(false);
    const user = userEvent.setup();
    render(<AppShell />);
    await user.keyboard("{Control>}j{/Control}");
    expect(useCommandLog.getState().open).toBe(true);
    await user.keyboard("{Meta>}j{/Meta}");
    expect(useCommandLog.getState().open).toBe(true);
  });

  it("toggles the Command Log with Cmd+J on macOS", async () => {
    vi.mocked(isMac).mockReturnValue(true);
    const user = userEvent.setup();
    render(<AppShell />);
    await user.keyboard("{Meta>}j{/Meta}");
    expect(useCommandLog.getState().open).toBe(true);
    await user.keyboard("{Meta>}j{/Meta}");
    expect(useCommandLog.getState().open).toBe(false);
  });

  it("insets the toolbar for the traffic lights on macOS only", () => {
    vi.mocked(isMac).mockReturnValue(true);
    const { unmount } = render(<AppShell />);
    expect(screen.getByTestId("toolbar")).toHaveAttribute("data-platform", "mac");
    unmount();
    vi.mocked(isMac).mockReturnValue(false);
    render(<AppShell />);
    expect(screen.getByTestId("toolbar")).not.toHaveAttribute("data-platform", "mac");
  });
});
