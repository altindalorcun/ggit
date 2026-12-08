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
