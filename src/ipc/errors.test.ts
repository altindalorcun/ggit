import { describe, expect, it } from "vitest";
import { initI18n } from "../i18n";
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

  it("keeps every backend kind", () => {
    const kinds = [
      "notARepository",
      "git",
      "gitNotFound",
      "notOpen",
      "internal",
      "timeout",
      "planExpired",
      "gitUnavailable",
    ] as const;
    for (const kind of kinds) {
      expect(toIpcError({ kind, message: "m" })).toEqual({ kind, message: "m" });
    }
  });

  it("maps kinds the frontend does not know to unknown, keeping the message", () => {
    expect(toIpcError({ kind: "fromTheFuture", message: "new backend error" })).toEqual({
      kind: "unknown",
      message: "new backend error",
    });
    // Renamed to gitNotFound; the old spelling is no longer a backend kind.
    expect(toIpcError({ kind: "notFound", message: "m" }).kind).toBe("unknown");
  });

  it("falls back for anything else", async () => {
    await initI18n("en-US");
    expect(toIpcError(new Error("boom"))).toEqual({ kind: "unknown", message: "boom" });
    expect(toIpcError(null)).toEqual({ kind: "unknown", message: "Unknown error" });
    expect(toIpcError({ kind: 1 })).toEqual({ kind: "unknown", message: "Unknown error" });
  });
});
