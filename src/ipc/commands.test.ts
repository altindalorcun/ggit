import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import type { AppInfo } from "./bindings/AppInfo";
import { answerAskpass, appInfo, reprobeGit } from "./commands";

describe("appInfo", () => {
  afterEach(() => clearMocks());

  it("resolves to the backend payload unchanged", async () => {
    const expected: AppInfo = {
      appVersion: "0.1.0",
      gitStatus: "missing",
      gitVersion: null,
      platform: "linux",
    };
    mockIPC((cmd) => (cmd === "app_info" ? expected : undefined));
    await expect(appInfo()).resolves.toEqual(expected);
  });
});

describe("reprobeGit", () => {
  afterEach(() => clearMocks());

  it("invokes reprobe_git and resolves to the fresh app info", async () => {
    const expected: AppInfo = {
      appVersion: "0.1.0",
      gitStatus: "ready",
      gitVersion: "git version 2.50.0",
      platform: "macos",
    };
    mockIPC((cmd) => (cmd === "reprobe_git" ? expected : undefined));
    await expect(reprobeGit()).resolves.toEqual(expected);
  });
});

describe("answerAskpass", () => {
  afterEach(() => clearMocks());

  it("invokes answer_askpass with the request id and the answer, or null to cancel", async () => {
    const calls: [string, unknown][] = [];
    mockIPC((cmd, args) => {
      calls.push([cmd, args]);
      return undefined;
    });
    await answerAskpass("r1", "s3cret");
    await answerAskpass("r2", null);
    expect(calls).toEqual([
      ["answer_askpass", { requestId: "r1", answer: "s3cret" }],
      ["answer_askpass", { requestId: "r2", answer: null }],
    ]);
  });
});
