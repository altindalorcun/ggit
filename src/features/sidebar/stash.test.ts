import { describe, expect, it } from "vitest";
import { parseStashMessage } from "./stash";

describe("parseStashMessage", () => {
  it("strips the 'On <branch>:' prefix of a named stash", () => {
    expect(parseStashMessage("On main: try the sidebar")).toEqual({
      branch: "main",
      message: "try the sidebar",
    });
  });

  it("strips 'WIP on <branch>: <sha>' of an unnamed stash", () => {
    expect(parseStashMessage("WIP on feature/x: 1a2b3c4 Fix the thing")).toEqual({
      branch: "feature/x",
      message: "Fix the thing",
    });
  });

  it("keeps messages it does not recognise", () => {
    expect(parseStashMessage("autostash")).toEqual({ branch: null, message: "autostash" });
  });

  it("keeps colons inside the message", () => {
    expect(parseStashMessage("On main: fix: the thing")).toEqual({
      branch: "main",
      message: "fix: the thing",
    });
  });
});
