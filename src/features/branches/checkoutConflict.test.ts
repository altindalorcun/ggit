import { describe, expect, it } from "vitest";
import { overwrittenFiles } from "./checkoutConflict";

const STDERR = [
  "error: Your local changes to the following files would be overwritten by checkout:",
  "\tsrc/app.ts",
  "\tREADME.md",
  "Please commit your changes or stash them before you switch branches.",
  "Aborting",
  "",
].join("\n");

describe("overwrittenFiles", () => {
  it("reads the tab-indented paths git lists before 'Please commit'", () => {
    expect(overwrittenFiles(STDERR)).toEqual(["src/app.ts", "README.md"]);
  });

  it("reads untracked files git would overwrite too, and CRLF output", () => {
    const stderr = [
      "error: The following untracked working tree files would be overwritten by checkout:",
      "\tnew.txt",
      "Please move or remove them before you switch branches.",
      "Aborting",
    ].join("\r\n");
    expect(overwrittenFiles(stderr)).toEqual(["new.txt"]);
  });

  it("finds nothing in other output", () => {
    expect(overwrittenFiles("fatal: something else\n\tnot a file\n")).toEqual([]);
  });
});
