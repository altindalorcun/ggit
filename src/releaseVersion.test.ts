import { describe, expect, it } from "vitest";
import { checkReleaseVersion } from "../scripts/check-release-version.mjs";

describe("checkReleaseVersion", () => {
  it("accepts a tag that matches the config version", () => {
    expect(checkReleaseVersion("v0.1.0", "0.1.0")).toBeNull();
  });

  it("names both versions on a mismatch", () => {
    const message = checkReleaseVersion("v0.2.0", "0.1.0");
    expect(message).toContain("0.2.0");
    expect(message).toContain("0.1.0");
  });

  it("refuses a tag without the v prefix", () => {
    expect(checkReleaseVersion("0.1.0", "0.1.0")).not.toBeNull();
  });

  it("refuses a pre-release tag", () => {
    expect(checkReleaseVersion("v0.1.0-rc.1", "0.1.0")).not.toBeNull();
  });
});
