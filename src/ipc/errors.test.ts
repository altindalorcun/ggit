import { describe, expect, it } from "vitest";
import { toIpcError } from "./errors";

describe("toIpcError", () => {
  it("passes through { kind, message } objects from ggit-core", () => {
    expect(toIpcError({ kind: "failed", message: "git exited with code 128", extra: 1 })).toEqual({
      kind: "failed",
      message: "git exited with code 128",
    });
  });

  it("wraps plain strings (Tauri's own rejections)", () => {
    expect(toIpcError("command foo not found")).toEqual({
      kind: "unknown",
      message: "command foo not found",
    });
  });

  it("falls back for anything else", () => {
    expect(toIpcError(new Error("boom"))).toEqual({ kind: "unknown", message: "boom" });
    expect(toIpcError(null)).toEqual({ kind: "unknown", message: "Unknown error" });
    expect(toIpcError({ kind: 1 })).toEqual({ kind: "unknown", message: "Unknown error" });
  });
});
