import { error } from "@tauri-apps/plugin-log";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { describeError, installGlobalErrorLogging } from "./diagnostics";

vi.mock("@tauri-apps/plugin-log", () => ({ error: vi.fn(async () => {}) }));

describe("diagnostics", () => {
  beforeEach(() => vi.mocked(error).mockClear());

  it("describes errors by stack, strings as is, anything else generically", () => {
    expect(describeError(new Error("boom"))).toContain("boom");
    expect(describeError("plain")).toBe("plain");
    expect(describeError({ secret: "x" })).toBe("non-error value thrown");
  });

  it("adds the message to WebKit-style stacks and keeps V8-style ones as they are", () => {
    const webkit = new Error("boom");
    webkit.stack = "run@http://x/a.js:1:2\nmain@http://x/a.js:3:4";
    expect(describeError(webkit)).toBe(
      "Error: boom\nrun@http://x/a.js:1:2\nmain@http://x/a.js:3:4",
    );
    const v8 = new Error("boom");
    v8.stack = "Error: boom\n    at run (http://x/a.js:1:2)";
    expect(describeError(v8)).toBe("Error: boom\n    at run (http://x/a.js:1:2)");
    const bare = new Error("boom");
    bare.stack = undefined;
    expect(describeError(bare)).toBe("Error: boom");
  });

  it("logs uncaught errors and unhandled rejections", async () => {
    const target = new EventTarget() as unknown as Window;
    installGlobalErrorLogging(target);
    const err = new ErrorEvent("error", { error: new Error("oops") });
    target.dispatchEvent(err);
    const rejection = new Event("unhandledrejection") as Event & { reason: unknown };
    rejection.reason = new Error("nope");
    target.dispatchEvent(rejection);
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
    expect(vi.mocked(error).mock.calls[0]?.[0]).toContain("oops");
    expect(vi.mocked(error).mock.calls[1]?.[0]).toContain("nope");
  });
});
