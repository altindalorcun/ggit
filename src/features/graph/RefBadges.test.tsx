import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it } from "vitest";
import { initI18n } from "../../i18n";
import type { Badge } from "./badges";
import { RefBadges } from "./RefBadges";

describe("RefBadges", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  it("shows up to three badges in full", () => {
    const badges: Badge[] = [
      { kind: "local", name: "main", isHead: true, upstream: "origin/main" },
      { kind: "remote", name: "origin/dev" },
      { kind: "tag", name: "v1.0" },
    ];
    render(<RefBadges badges={badges} />);
    expect(screen.getByText("main")).toBeInTheDocument();
    expect(screen.getByText(", in sync with origin/main")).toBeInTheDocument();
    expect(screen.getByText("origin/dev")).toBeInTheDocument();
    expect(screen.getByText("v1.0")).toBeInTheDocument();
    expect(screen.queryByText(/^\+/)).not.toBeInTheDocument();
  });

  it("collapses overflow into +N with a tooltip listing every ref", async () => {
    const user = userEvent.setup();
    const badges: Badge[] = [
      { kind: "head" },
      { kind: "local", name: "main", isHead: false, upstream: null },
      { kind: "remote", name: "origin/main" },
      { kind: "tag", name: "v1.0" },
    ];
    render(<RefBadges badges={badges} />);
    expect(screen.getByText("HEAD")).toBeInTheDocument();
    expect(screen.queryByText("v1.0")).not.toBeInTheDocument();
    const more = screen.getByText("+2");

    await user.hover(more);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("HEAD");
    expect(tooltip).toHaveTextContent("origin/main");
    expect(tooltip).toHaveTextContent("v1.0");
  });

  it("spells out hidden characters in every ref name, also in the overflow tooltip", async () => {
    const user = userEvent.setup();
    const badges: Badge[] = [
      { kind: "local", name: "ma\u202ein", isHead: true, upstream: "origin/ma\u202ein" },
      { kind: "remote", name: "origin/de\u200bv" },
      { kind: "tag", name: "v1\u202e.0" },
    ];
    const { unmount } = render(<RefBadges badges={badges} />);
    expect(screen.getByText("ma\\u202ein")).toBeInTheDocument();
    expect(screen.getByText(", in sync with origin/ma\\u202ein")).toBeInTheDocument();
    expect(screen.getByText("origin/de\\u200bv")).toBeInTheDocument();
    expect(screen.getByText("v1\\u202e.0")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/[\u202e\u200b]/);
    unmount();

    render(<RefBadges badges={[{ kind: "head" }, ...badges]} />);
    await user.hover(screen.getByText("+2"));
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("v1\\u202e.0");
    expect(tooltip.textContent).not.toMatch(/[\u202e\u200b]/);
  });
});
