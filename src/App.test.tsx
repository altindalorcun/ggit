import { render } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import App from "./App";
import { initI18n } from "./i18n";

describe("App", () => {
  beforeAll(async () => {
    await initI18n("en-US");
  });

  it("renders without crashing", () => {
    const { container } = render(<App />);
    expect(container.firstElementChild).toBeInTheDocument();
  });
});
